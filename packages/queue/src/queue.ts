// QUEUE — Postgres substrate with the CLAIM/LEASE/RELEASE core.
//
// CENTRAL DECISION: the queue is Postgres-only — pure Postgres over the `job`
// table, no external broker on the queue path (FOR UPDATE SKIP LOCKED + a
// visibility-timeout lease). Reasons: the pull model = pull with WHERE;
// eligibility predicates compose in SQL; INVARIANT A (≤1 in-flight per group) is a
// self-releasing NOT EXISTS in the claim; idempotent deposit + tombstone-check are a
// local query; a single transactional commit with dispatch/balance is the onReserve
// seam; the job/tombstone truth lives in PG.
//
// Every operation runs inside withAccount(account_id, tx => ...): the transaction
// sets `SET LOCAL app.account_id` and the RLS policies isolate per account. The
// hot-path (reserveNext) uses a raw CLAIM CTE (FOR UPDATE SKIP LOCKED) — Prisma
// doesn't expose it.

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
  AccountId,
  DepositResult,
  Queue,
  JobId,
  QueueJob,
  Reservation,
  ReservationReq,
  TerminalListener,
  Unsubscribe,
} from "./types.js";

/** Visibility timeout of a claim (the per-job lease). */
const LEASE_TTL_MS = 120_000;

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
  blast_policy: unknown;
  state: string;
  round_at: Date | null;
  locked_by: string | null;
  lease_id: string | null;
  lease_expires_at: Date | null;
  attempts: number;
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
  // deposit — idempotent + tombstone-check, writes the round schedule
  // ───────────────────────────────────────────────────────────────────────

  async deposit(envelope: Job): Promise<DepositResult> {
    const now = this.now();
    // The canonical scheduling path (pipeline jobRow) writes `round_at` directly.
    // A direct deposit may carry it on the envelope; absent → free-pass at `now`.
    const roundAt = (envelope as { round_at?: Date }).round_at ?? now;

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
              roundAt, // free-pass jobs default to now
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
            lockedBy: true,
            batchId: true,
            source: true,
          },
        });

        const cancelled: JobId[] = [];
        const ignored: JobId[] = [];
        const feedback: TerminalFeedback[] = [];

        for (const p of targets) {
          // Only cancel what is VISIBLE (pending, not claimed). Already terminal
          // or claimed (locked_by set) → the decision belongs to the consumer
          // (ack/nack).
          if (p.state !== "pending" || p.lockedBy !== null) {
            ignored.push(p.jobId as JobId);
            continue;
          }
          // CAS: only affects `pending` rows that are NOT claimed (locked_by NULL).
          const upd = await tx.job.updateMany({
            where: {
              jobId: p.jobId,
              state: "pending",
              lockedBy: null,
            },
            data: {
              state: "not_delivered",
              terminalReason: "cancelado pelo producer",
            },
          });
          if (upd.count === 0) {
            // cancel vs. consume race: got claimed (locked_by set) or became
            // terminal between the read and the write.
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
  // reserveNext — the CLAIM (single CTE: select due → lease, FOR UPDATE SKIP LOCKED)
  // ───────────────────────────────────────────────────────────────────────

  async reserveNext(req: ReservationReq): Promise<Reservation | null> {
    if (req.coveredGroups.length === 0) return null;
    const now = this.now();
    const leaseId = randomLeaseId();
    const leaseExpires = new Date(
      now.getTime() + (req.lease_ttl_ms ?? LEASE_TTL_MS),
    );

    try {
      return await withAccount(
        req.account_id,
        async (tx) => {
          // CLAIM in one statement: the CTE selects the lowest-round due,
          // claimable job for one of the chip's covered groups (gated by
          // INVARIANT C for campaigns + INVARIANT A's ≤1-in-flight-per-group),
          // FOR UPDATE OF j SKIP LOCKED; the outer UPDATE leases it (locked_by /
          // lease_id / lease_expires_at, attempts++).
          const rows = await tx.$queryRaw<JobRow[]>`
            WITH c AS (
              SELECT j.job_id
              FROM job j
              LEFT JOIN campaign cmp ON cmp.id = j.batch_id AND j.source = 'campaign'
              WHERE j.account_id = ${req.account_id}
                AND j.group_id = ANY(${req.coveredGroups}::text[])
                AND j.state = 'pending'
                AND j.locked_by IS NULL
                AND j.round_at <= ${now}
                -- INVARIANT C: campaign jobs gated by the released round; blasts free-pass.
                AND (j.source <> 'campaign'
                     OR (cmp.current_round_at IS NOT NULL
                         AND j.round_at <= cmp.current_round_at))
                -- INVARIANT A: ≤1 in-flight per group (self-releasing predicate).
                AND NOT EXISTS (
                  SELECT 1 FROM job x
                  WHERE x.group_id = j.group_id
                    AND x.state = 'pending'
                    AND x.locked_by IS NOT NULL
                )
              ORDER BY j.round_at, j.deposited_at, j.job_id
              FOR UPDATE OF j SKIP LOCKED
              LIMIT 1
            )
            UPDATE job
            SET locked_by = ${req.chip},
                lease_id = ${leaseId},
                lease_expires_at = ${leaseExpires},
                attempts = attempts + 1,
                updated_at = ${now}
            FROM c
            WHERE job.job_id = c.job_id
            RETURNING job.job_id, job.account_id, job.group_id, job.source,
                      job.batch_id, job.rate_key, job.post, job.blast_policy,
                      job.state, job.round_at, job.locked_by, job.lease_id,
                      job.lease_expires_at, job.attempts, job.deposited_at,
                      job.terminal_reason
          `;

          const row = rows[0];
          if (!row) return null;

          const reservation = rowToReservation(row);

          // Transactional SEAM: the consumer hook (atomic dispatch — balance
          // debit + dispatch INSERT) commits TOGETHER with the reservation.
          // Returning `{abort:true}` → clean rollback (becomes null outside the
          // TX); throwing → aborts the TX and propagates.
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
      ack.lease_id,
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
      nack.lease_id,
      "not_delivered",
      "not_delivered",
      "consumer_nack",
      nack.reason,
    );
  }

  private async terminalize(
    account_id: AccountId,
    job_id: JobId,
    lease_id: string,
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

        // CAS: lease_id MUST match — a late ack from an expired-then-reclaimed
        // lease updates 0 rows (anti-ABA), never closing a job the new chip is
        // mid-sending. Clears the lease columns on the terminal transition.
        const upd = await tx.job.updateMany({
          where: { jobId: job_id, state: "pending", leaseId: lease_id },
          data: {
            state: jobState,
            lockedBy: null,
            leaseId: null,
            leaseExpiresAt: null,
            terminalReason: reason ?? cause,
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
  // releaseRound — INVARIANT C release step (per-campaign, ~1s loop)
  // ───────────────────────────────────────────────────────────────────────

  async releaseRound(account_id: AccountId): Promise<{ advanced: string[] }> {
    const now = this.now();
    return withAccount(
      account_id,
      async (tx) => {
        // One atomic, idempotent statement per account: advance every campaign
        // that MAY advance — to the MIN pending round that is due, but only when
        // never started OR the dispatch gate has elapsed. Resets the gate on
        // advance. Two concurrent ticks cannot double-advance: the second sees the
        // new current_round_at and its `round_at > current_round_at` filter
        // excludes the already-released round (single-statement atomicity).
        const rows = await tx.$queryRaw<{ id: string }[]>`
          WITH due AS (
            SELECT cmp.id AS campaign_id,
                   MIN(j.round_at) AS next_round
            FROM campaign cmp
            JOIN job j ON j.batch_id = cmp.id AND j.source = 'campaign'
            WHERE cmp.account_id = ${account_id}
              AND j.state = 'pending'
              AND j.round_at <= ${now}
              AND j.round_at > COALESCE(cmp.current_round_at, '-infinity'::timestamp)
              -- gate: advance only when never started OR the interval has elapsed
              AND (cmp.current_round_at IS NULL
                   OR (cmp.dispatch_gate_at IS NOT NULL AND ${now} >= cmp.dispatch_gate_at))
            GROUP BY cmp.id
          )
          UPDATE campaign cmp
          SET current_round_at = due.next_round,
              dispatch_gate_at = NULL,            -- reset the interval clock on advance
              updated_at = ${now}
          FROM due
          WHERE cmp.id = due.campaign_id
          RETURNING cmp.id
        `;
        return { advanced: rows.map((r) => r.id) };
      },
      this.db,
    );
  }

  // ───────────────────────────────────────────────────────────────────────
  // advanceCampaignGate — INVARIANT C anchor (on the first actual send of a round)
  // ───────────────────────────────────────────────────────────────────────

  async advanceCampaignGate(
    account_id: AccountId,
    campaign_id: string,
    sentRoundAt: Date,
  ): Promise<void> {
    const now = this.now();
    await withAccount(
      account_id,
      async (tx) => {
        // Set the gate on the FIRST actual send of the CURRENT round only.
        // intervalMs maps to DB col "intervalo_ms". Idempotent across concurrent
        // sends of the same round: only the first send (gate IS NULL) wins.
        await tx.$executeRaw`
          UPDATE campaign
          SET dispatch_gate_at = ${now} + (intervalo_ms * interval '1 millisecond'),
              updated_at = ${now}
          WHERE id = ${campaign_id}
            AND current_round_at = ${sentRoundAt}
            AND dispatch_gate_at IS NULL
        `;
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
 * PURE due-check mirroring the claim's SQL clause `round_at <= now` (a null round
 * = no hold → due). A whole round shares one `round_at` (the domain stamps the same
 * instant on all the link's group-jobs), so this predicate decides the WHOLE round.
 * Exposed for deterministic testing of the round boundary (the real query in the
 * CLAIM is the source of truth; this is the same computation in TS).
 *
 * @param roundAt the round's scheduled instant (null = no hold → due).
 * @param now     the evaluation instant.
 */
export function roundDue(
  roundAt: Date | null | undefined,
  now: Date,
): boolean {
  if (!roundAt) return true; // no hold → due.
  return roundAt.getTime() <= now.getTime();
}

/**
 * Builds a `Reservation` from the claimed row. `lease_id`/`lease_expires_at` come
 * off the row itself (the CLAIM wrote them in the same statement).
 */
function rowToReservation(row: JobRow): Reservation {
  const job = rowToJob(row);
  return {
    job,
    job_id: row.job_id as JobId,
    group_id: job.group_id,
    lease_id: row.lease_id as string,
    lease_expires_at: row.lease_expires_at as Date,
  };
}

/**
 * Maps a raw row to the queue's `QueueJob` — the contract envelope PLUS `round_at`
 * (queue state the runner needs to anchor the per-campaign gate, Open Risk #2).
 * `source → {campaign_id|blast_id}` is derived from `batch_id` (linkage §1).
 */
function rowToJob(row: JobRow): QueueJob {
  const source =
    row.source === "campaign"
      ? { type: "campaign" as const, campaign_id: row.batch_id as never }
      : { type: "quick_blast" as const, blast_id: row.batch_id as never };
  return {
    job_id: row.job_id as JobId,
    account_id: row.account_id as AccountId,
    group_id: row.group_id as QueueJob["group_id"],
    source,
    batch_id: row.batch_id as never,
    rate_key: row.rate_key as never,
    post: row.post as QueueJob["post"],
    blast_policy: (row.blast_policy as QueueJob["blast_policy"]) ?? undefined,
    round_at: row.round_at,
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
