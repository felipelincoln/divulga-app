// QUEUE — Postgres substrate with SELECT ... FOR UPDATE SKIP LOCKED.
//
// CENTRAL DECISION (reasoned reversal of the PLAN's BullMQ choice): the queue is
// pure Postgres over the `job` table. Reasons: the pull model = pull with WHERE;
// eligibility predicates compose in SQL; per-lane exclusivity is already
// `lane_lease`; idempotent deposit + tombstone-check are a local query; a single
// transactional commit with dispatch/balance lands in Phase 3; the job/tombstone
// truth already lives in PG. Redis stays OUT of the queue path.
//
// Every operation runs inside withAccount(account_id, tx => ...): the transaction
// sets `SET LOCAL app.account_id` and the RLS policies isolate per account. The
// hot-path (reserveNext) uses raw SQL (FOR UPDATE SKIP LOCKED) — Prisma doesn't
// expose it.

import type { PrismaClient } from "@divulga/db";
import { Prisma, withAccount } from "@divulga/db";
import type {
  Cancellation,
  ChipAck,
  ChipNack,
  TerminalFeedback,
  Job,
} from "@divulga/contracts";

import type {
  CancelResult,
  ChipId,
  AccountId,
  DepositResult,
  Queue,
  GroupId,
  JobId,
  LaneLease,
  Reservation,
  ReservationReq,
  TerminalListener,
  Unsubscribe,
} from "./types.js";

interface QueueDeps {
  db: PrismaClient;
  /** Injectable clock (deterministic tests). Default = Date.now. */
  now?: () => Date;
}

/** Raw job row read via raw SQL (Postgres snake_case). */
interface JobRow {
  job_id: string;
  account_id: string;
  group_id: string;
  source: string;
  batch_id: string;
  rate_key: string;
  post: unknown;
  template_version: number | null;
  blast_policy: unknown;
  state: string;
  sub_state: string | null;
  available_at: Date | null;
  deposited_at: Date;
  terminal_reason: string | null;
}

class QueueImpl implements Queue {
  private readonly db: PrismaClient;
  private readonly now: () => Date;
  private readonly listeners = new Set<TerminalListener>();

  constructor(deps: QueueDeps) {
    this.db = deps.db;
    this.now = deps.now ?? (() => new Date());
  }

  // ───────────────────────────────────────────────────────────────────────
  // feedback (queue → producer)
  // ───────────────────────────────────────────────────────────────────────

  onTerminal(cb: TerminalListener): Unsubscribe {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /**
   * Emits the terminals AFTER the commit. The transaction writes the terminal
   * state + tombstone; the fan-out to producers happens outside the TX
   * (best-effort, synchronous for tests). A durable producer would use the
   * feedback outbox.
   */
  private emitTerminals(fs: TerminalFeedback[]): void {
    for (const f of fs) {
      for (const cb of this.listeners) {
        cb(f);
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // deposit — idempotent + tombstone-check + initial gating
  // ───────────────────────────────────────────────────────────────────────

  async deposit(envelope: Job): Promise<DepositResult> {
    const now = this.now();
    const { sub_state, available_at } = initialGating(envelope, now);

    return withAccount(
      envelope.account_id,
      async (tx) => {
        // 1. Tombstone-check: cancelled/terminal does not resurrect.
        const ts = await tx.jobTombstone.findUnique({
          where: { jobId: envelope.job_id },
          select: { jobId: true },
        });
        if (ts) {
          return { result: "tombstoned", job_id: envelope.job_id };
        }

        // 2. Upsert by job_id: INSERT ... ON CONFLICT DO NOTHING → duplicate.
        //    createMany with skipDuplicates gives the idempotent no-op without
        //    throwing.
        const ins = await tx.job.createMany({
          data: [
            {
              jobId: envelope.job_id,
              accountId: envelope.account_id,
              groupId: envelope.group_id,
              source: envelope.source.type as Prisma.JobCreateManyInput["source"],
              batchId: envelope.batch_id,
              rateKey: envelope.rate_key,
              post: envelope.post as Prisma.InputJsonValue,
              blastPolicy: envelope.blast_policy
                ? (envelope.blast_policy as Prisma.InputJsonValue)
                : Prisma.JsonNull,
              state: "pending",
              subState: sub_state,
              availableAt: available_at,
              depositedAt: now,
            },
          ],
          skipDuplicates: true,
        });

        if (ins.count === 0) {
          return { result: "duplicate", job_id: envelope.job_id };
        }
        return { result: "deposited", job_id: envelope.job_id };
      },
      this.db,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // cancel — compare-and-set over `pending`, + tombstone + feedback
  // ───────────────────────────────────────────────────────────────────────

  async cancel(
    account_id: AccountId,
    target: Cancellation,
  ): Promise<CancelResult> {
    const now = this.now();

    const out = await withAccount(
      account_id,
      async (tx) => {
        // Target universe (to separate cancelled from ignored).
        const where: Prisma.JobWhereInput =
          target.type === "job_id"
            ? { jobId: target.job_id }
            : { batchId: target.batch_id };

        const targets = await tx.job.findMany({
          where,
          select: {
            jobId: true,
            state: true,
            subState: true,
            batchId: true,
            source: true,
          },
        });

        const cancelled: JobId[] = [];
        const ignored: JobId[] = [];
        const feedback: TerminalFeedback[] = [];

        for (const p of targets) {
          // Only cancel what is VISIBLE (pending, not under lease). Already
          // terminal or on_lease → the decision belongs to the consumer
          // (ack/nack).
          if (p.state !== "pending" || p.subState === "on_lease") {
            ignored.push(p.jobId as JobId);
            continue;
          }
          // CAS: only affects `pending` NOT-on_lease (awaiting_*/eligible).
          const upd = await tx.job.updateMany({
            where: {
              jobId: p.jobId,
              state: "pending",
              NOT: { subState: "on_lease" },
            },
            data: {
              state: "not_delivered",
              subState: null,
              terminalReason: "cancelado pelo producer",
              availableAt: null,
            },
          });
          if (upd.count === 0) {
            // cancel vs. consume race: became on_lease/terminal between the read
            // and the write.
            ignored.push(p.jobId as JobId);
            continue;
          }
          // Durable tombstone → replay becomes a no-op.
          await tx.jobTombstone.create({
            data: {
              jobId: p.jobId,
              accountId: account_id,
              finalState: "cancelled",
              terminalizedAt: now,
            },
          });
          cancelled.push(p.jobId as JobId);
          feedback.push(
            buildFeedback(p, account_id, "not_delivered", "cancelled", now),
          );
        }

        return { cancelled, ignored, feedback };
      },
      this.db,
    );

    this.emitTerminals(out.feedback);
    return { cancelled: out.cancelled, ignored: out.ignored };
  }

  // ───────────────────────────────────────────────────────────────────────
  // reserveNext — the PULL (FOR UPDATE SKIP LOCKED), exclusive per lane
  // ───────────────────────────────────────────────────────────────────────

  async reserveNext(req: ReservationReq): Promise<Reservation | null> {
    if (req.lanes.length === 0) return null;
    const now = this.now();
    const acquire = req.acquire_lease ?? true;
    const laneLeaseTtl = req.lane_lease_ttl_ms ?? req.lease_ttl_ms;

    try {
      return await withAccount(
        req.account_id,
        async (tx) => {
        // 1. Per-lane exclusivity: find which lanes this owner holds NOW (live
        //    lease) and, if allowed, acquire the lease of free/expired ones. We
        //    keep the EPOCH of each held lane — the consumer uses it for the
        //    heartbeat (renewLaneLease requires the exact epoch; without it the
        //    lane expires while the socket is live = split-brain under the
        //    cadence floor).
        const held: GroupId[] = [];
        const heldLanes: Array<{ group: GroupId; epoch: number }> = [];
        for (const group of req.lanes) {
          const epoch = await acquireLaneIfPossible(
            tx,
            req.account_id,
            group,
            req.owner,
            acquire ? laneLeaseTtl : 0,
            now,
            acquire,
          );
          if (epoch !== null) {
            held.push(group);
            heldLanes.push({ group, epoch });
          }
        }
        if (held.length === 0) return null;

        // 2. FIFO pull among eligibles with FOR UPDATE SKIP LOCKED, over the
        //    held lanes. SKIP LOCKED guarantees concurrent pulls never collide.
        const rows = await tx.$queryRaw<JobRow[]>`
          SELECT job_id, account_id, group_id, source, batch_id, rate_key,
                 post, template_version, blast_policy, state, sub_state,
                 available_at, deposited_at, terminal_reason
          FROM job
          WHERE account_id = ${req.account_id}
            AND group_id = ANY(${held}::text[])
            AND state = 'pending'
            AND sub_state = 'eligible'
            AND (available_at IS NULL OR available_at <= ${now})
          ORDER BY deposited_at ASC, job_id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        `;

        const row = rows[0];
        if (!row) return null;

        // 3. Mark on_lease + write lease_id/expiry (anti-ABA via fresh lease_id).
        const leaseId = randomLeaseId();
        const leaseExpires = new Date(now.getTime() + req.lease_ttl_ms);
        await tx.$executeRaw`
          UPDATE job
          SET sub_state = 'on_lease',
              available_at = ${leaseExpires},
              terminal_reason = ${leaseId},
              updated_at = ${now}
          WHERE job_id = ${row.job_id}
        `;

        const reservation = rowToReservation(row, leaseId, leaseExpires, heldLanes);

        // 4. Transactional SEAM: the consumer hook (atomic dispatch — balance
        //    debit + dispatch INSERT) commits TOGETHER with the reservation.
        //    Returning `{abort:true}` → clean rollback (becomes null outside the
        //    TX); throwing → aborts the TX and propagates.
        if (req.onReserve) {
          const r = await req.onReserve(tx, reservation);
          if (r?.abort) throw new CleanRollback();
        }

        return reservation;
        },
        this.db,
      );
    } catch (e) {
      // Clean-rollback sentinel (e.g. balance hit zero in the race) → null, no error.
      if (e instanceof CleanRollback) return null;
      throw e;
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // ack — terminal feedback delivered (chip → queue)
  // ───────────────────────────────────────────────────────────────────────

  async ack(account_id: AccountId, ack: ChipAck): Promise<void> {
    await this.terminalize(
      account_id,
      ack.job_id,
      "delivered",
      "delivered",
      "consumer_ack",
      undefined,
    );
  }

  async nack(account_id: AccountId, nack: ChipNack): Promise<void> {
    await this.terminalize(
      account_id,
      nack.job_id,
      "not_delivered",
      "not_delivered",
      "consumer_nack",
      nack.reason,
    );
  }

  private async terminalize(
    account_id: AccountId,
    job_id: JobId,
    jobState: "delivered" | "not_delivered",
    tombstoneFinalState: "delivered" | "not_delivered",
    cause: "consumer_ack" | "consumer_nack",
    reason: string | undefined,
  ): Promise<void> {
    const now = this.now();

    const feedback = await withAccount(
      account_id,
      async (tx) => {
        const p = await tx.job.findUnique({
          where: { jobId: job_id },
          select: { jobId: true, state: true, batchId: true, source: true },
        });
        if (!p) return null;
        // Idempotency: if already terminal, don't re-emit (ack/nack at-least-once).
        if (p.state !== "pending") return null;

        // CAS: only closes if still pending (on_lease becomes terminal here).
        const upd = await tx.job.updateMany({
          where: { jobId: job_id, state: "pending" },
          data: {
            state: jobState,
            subState: null,
            terminalReason: reason ?? cause,
            availableAt: null,
          },
        });
        if (upd.count === 0) return null;

        await tx.jobTombstone.create({
          data: {
            jobId: job_id,
            accountId: account_id,
            finalState: tombstoneFinalState,
            terminalizedAt: now,
          },
        });

        return buildFeedback(p, account_id, jobState, cause, now, reason);
      },
      this.db,
    );

    if (feedback) this.emitTerminals([feedback]);
  }

  // ───────────────────────────────────────────────────────────────────────
  // lane lease cycle
  // ───────────────────────────────────────────────────────────────────────

  async acquireLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    ttl_ms: number,
  ): Promise<LaneLease | null> {
    const now = this.now();
    return withAccount(
      account_id,
      (tx) => acquireLane(tx, account_id, group_id, owner, ttl_ms, now),
      this.db,
    );
  }

  async renewLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
    ttl_ms: number,
  ): Promise<boolean> {
    const now = this.now();
    const newExpires = new Date(now.getTime() + ttl_ms);
    return withAccount(
      account_id,
      async (tx) => {
        // Heartbeat: extend ONLY if still the owner with the expected epoch.
        const r = await tx.$executeRaw`
          UPDATE lane_lease
          SET expires_at = ${newExpires}, updated_at = ${now}
          WHERE group_id = ${group_id}
            AND chip_id = ${owner}
            AND epoch = ${epoch}
            AND expires_at > ${now}
        `;
        return r > 0;
      },
      this.db,
    );
  }

  async releaseLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
  ): Promise<void> {
    const now = this.now();
    await withAccount(
      account_id,
      async (tx) => {
        // Release (overflow/handoff): only the current owner with the right
        // epoch releases. Marks expired (doesn't delete — preserves epoch for
        // the next holder's anti-ABA).
        await tx.$executeRaw`
          UPDATE lane_lease
          SET expires_at = ${now}, updated_at = ${now}
          WHERE group_id = ${group_id}
            AND chip_id = ${owner}
            AND epoch = ${epoch}
        `;
      },
      this.db,
    );
  }

  async reapStaleLeases(account_id: AccountId): Promise<GroupId[]> {
    const now = this.now();
    return withAccount(
      account_id,
      async (tx) => {
        // Expired lane leases (dead/dropped chip) → the lane becomes free for
        // another chip to take over. We don't delete: expires_at < now already
        // makes it acquirable; we return the affected lanes for the orchestrator
        // to react.
        const rows = await tx.$queryRaw<{ group_id: string }[]>`
          SELECT group_id FROM lane_lease
          WHERE account_id = ${account_id} AND expires_at < ${now}
        `;
        return rows.map((r) => r.group_id as GroupId);
      },
      this.db,
    );
  }

  async reapStaleJobs(account_id: AccountId): Promise<JobId[]> {
    const now = this.now();
    return withAccount(
      account_id,
      async (tx) => {
        // Expired JOB lease (consumer dropped without ack/nack) → represent:
        // revert on_lease → eligible. An expired lease alone is NOT terminal.
        const rows = await tx.$queryRaw<{ job_id: string }[]>`
          UPDATE job
          SET sub_state = 'eligible',
              available_at = NULL,
              terminal_reason = NULL,
              updated_at = ${now}
          WHERE account_id = ${account_id}
            AND state = 'pending'
            AND sub_state = 'on_lease'
            AND available_at IS NOT NULL
            AND available_at < ${now}
          RETURNING job_id
        `;
        return rows.map((r) => r.job_id as JobId);
      },
      this.db,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // gating tick — promotes awaiting_window → eligible when available_at is due
  // ───────────────────────────────────────────────────────────────────────

  async tickGating(account_id: AccountId): Promise<JobId[]> {
    const now = this.now();
    return withAccount(
      account_id,
      async (tx) => {
        // CADENCE REDESIGN — the interval is FOLDED INTO `available_at` upstream
        // (the domain pre-stamps each round's scheduled instant from the campaign
        // cursor, anchored to window_open + R×interval). So gating is now a plain
        // promotion: every `pending`/`awaiting_window` job whose `available_at <=
        // now` becomes `eligible`. A whole round (all the link's group-jobs share
        // ONE `available_at`) promotes together. No more per-rate_key interval gate,
        // no DISTINCT-ON one-per-key throttle, no rate_key_release stamp.
        // `FOR UPDATE SKIP LOCKED` still serializes concurrent ticks cleanly.
        const promoted = await tx.$queryRaw<{ job_id: string }[]>`
          WITH locked AS (
            SELECT job_id
            FROM job
            WHERE account_id = ${account_id}
              AND state = 'pending'
              AND sub_state = 'awaiting_window'
              AND (available_at IS NULL OR available_at <= ${now})
            FOR UPDATE SKIP LOCKED
          ),
          promoted AS (
            UPDATE job p
            SET sub_state = 'eligible', updated_at = ${now}
            FROM locked l
            WHERE p.job_id = l.job_id
            RETURNING p.job_id
          )
          SELECT job_id FROM promoted
        `;
        return promoted.map((r) => r.job_id as JobId);
      },
      this.db,
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * CLEAN-rollback sentinel for the `onReserve` seam: thrown INSIDE the TX to
 * force `$transaction` to roll back, caught OUTSIDE to become `null` without
 * propagating an error. Distinguishes "abort without failure" (balance hit zero)
 * from a real error.
 */
class CleanRollback extends Error {
  constructor() {
    super("rollback-sem-erro");
    this.name = "RollbackSemErro";
  }
}

/**
 * PURE predicate mirroring the SQL clause in the (redesigned) `tickGating`:
 * `available_at IS NULL OR available_at <= now`. The cadence interval is now
 * FOLDED INTO each round's `available_at` (computed by the domain from the campaign
 * cursor), so gating is a plain due-check — no per-rate_key interval math. A whole
 * round shares one `available_at`, so this predicate decides the WHOLE round.
 * Exposed for deterministic testing of the promotion boundary (the real query is
 * the source of truth; this is the same computation in TS).
 *
 * @param availableAt the round's scheduled instant (null = no hold → due).
 * @param now         the tick instant.
 */
export function roundDue(
  availableAt: Date | null | undefined,
  now: Date,
): boolean {
  if (!availableAt) return true; // no hold → due.
  return availableAt.getTime() <= now.getTime();
}

/**
 * Initial gating at deposit (cadence redesign). The round's `available_at` is now
 * pre-computed by the DOMAIN (campaign cursor; TZ-aware window+interval folded into
 * one instant) and the job row is written there BEFORE the relay deposits — so this
 * path only fires on a direct deposit of a NEW job.
 *
 *  - WITHOUT a blast policy (quick blast) → born eligible now (free pass).
 *  - WITH a policy → eligible now. The queue NO LONGER computes a window here (the
 *    domain owns the schedule via `available_at`). A policy-carrying job that needs
 *    holding is deposited with its `available_at` already stamped on the row (the
 *    common pipeline path), which this no-op-duplicate deposit never overwrites.
 */
function initialGating(
  envelope: Job,
  now: Date,
): { sub_state: "eligible" | "awaiting_window"; available_at: Date } {
  // The schedule lives on the row (stamped by the domain). On a fresh direct
  // deposit we have no round context here, so the job is born eligible; gating's
  // tick promotes by `available_at` regardless.
  void envelope;
  return { sub_state: "eligible", available_at: now };
}

/**
 * Acquires the lane lease if free/expired; INSERT ... ON CONFLICT DO UPDATE only
 * steals when expires_at < now, bumping epoch (anti-ABA). Renews if already the
 * owner.
 */
async function acquireLane(
  tx: Prisma.TransactionClient,
  account_id: AccountId,
  group_id: GroupId,
  owner: ChipId,
  ttl_ms: number,
  now: Date,
): Promise<LaneLease | null> {
  const expires = new Date(now.getTime() + ttl_ms);
  const rows = await tx.$queryRaw<
    { group_id: string; account_id: string; chip_id: string; epoch: number; expires_at: Date }[]
  >`
    INSERT INTO lane_lease (group_id, account_id, chip_id, expires_at, epoch, created_at, updated_at)
    VALUES (${group_id}, ${account_id}, ${owner}, ${expires}, 0, ${now}, ${now})
    ON CONFLICT (group_id) DO UPDATE
      SET chip_id = EXCLUDED.chip_id,
          expires_at = EXCLUDED.expires_at,
          epoch = lane_lease.epoch + 1,
          updated_at = ${now}
      WHERE lane_lease.expires_at < ${now}
         OR lane_lease.chip_id = ${owner}
    RETURNING group_id, account_id, chip_id, epoch, expires_at
  `;
  const r = rows[0];
  if (!r) return null; // another chip holds the live lease.
  return {
    group_id: r.group_id as GroupId,
    account_id: r.account_id as AccountId,
    owner: r.chip_id as ChipId,
    epoch: r.epoch,
    expires_at: r.expires_at,
  };
}

/**
 * Variant used in the pull: if `acquire`, tries to acquire/renew the lease;
 * otherwise just confirms the owner already holds the lane's live lease. Returns
 * the held lease's EPOCH (so the heartbeat renews with the exact epoch) or `null`
 * if the owner can't serve this lane now.
 */
async function acquireLaneIfPossible(
  tx: Prisma.TransactionClient,
  account_id: AccountId,
  group_id: GroupId,
  owner: ChipId,
  ttl_ms: number,
  now: Date,
  acquire: boolean,
): Promise<number | null> {
  if (acquire) {
    const lease = await acquireLane(tx, account_id, group_id, owner, ttl_ms, now);
    return lease ? lease.epoch : null;
  }
  const rows = await tx.$queryRaw<{ epoch: number }[]>`
    SELECT epoch FROM lane_lease
    WHERE group_id = ${group_id}
      AND chip_id = ${owner}
      AND expires_at > ${now}
  `;
  return rows.length > 0 ? rows[0]!.epoch : null;
}

function rowToReservation(
  row: JobRow,
  leaseId: string,
  expires: Date,
  heldLanes: ReadonlyArray<{ group: GroupId; epoch: number }>,
): Reservation {
  const job = rowToJob(row);
  return {
    job,
    job_id: row.job_id as JobId,
    group_id: row.group_id as GroupId,
    lease_id: leaseId,
    lease_expires_at: expires,
    held_lanes: heldLanes,
  };
}

function rowToJob(row: JobRow): Job {
  const source =
    row.source === "campaign"
      ? { type: "campaign" as const, campaign_id: row.batch_id as never }
      : { type: "quick_blast" as const, blast_id: row.batch_id as never };
  return {
    job_id: row.job_id as JobId,
    account_id: row.account_id as AccountId,
    group_id: row.group_id as GroupId,
    source,
    batch_id: row.batch_id as never,
    rate_key: row.rate_key as never,
    post: row.post as Job["post"],
    template_version: row.template_version ?? undefined,
    blast_policy: (row.blast_policy as Job["blast_policy"]) ?? undefined,
  };
}

function buildFeedback(
  p: { jobId: string; batchId: string; source: string },
  account_id: AccountId,
  state: "delivered" | "not_delivered",
  cause: "consumer_ack" | "consumer_nack" | "cancelled" | "dispatch_uncertain",
  now: Date,
  reason?: string,
): TerminalFeedback {
  const source =
    p.source === "campaign"
      ? { type: "campaign" as const, campaign_id: p.batchId as never }
      : { type: "quick_blast" as const, blast_id: p.batchId as never };
  return {
    job_id: p.jobId as JobId,
    account_id,
    batch_id: p.batchId as never,
    source,
    state,
    cause,
    reason,
    terminalized_at: now,
  };
}

function randomLeaseId(): string {
  // Anti-ABA token — unique per reservation. crypto.randomUUID suffices.
  return globalThis.crypto.randomUUID();
}

/**
 * Creates the Postgres-backed queue. `deps.db` is the PrismaClient (the
 * @divulga/db singleton). `deps.now` allows an injectable clock in tests.
 */
export function createQueue(deps: QueueDeps): Queue {
  return new QueueImpl(deps);
}
