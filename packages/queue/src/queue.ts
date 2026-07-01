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
import { sqlGroupEligible } from "@divulga/contracts";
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
  locked_by: string | null;
  lease_id: string | null;
  lease_expires_at: Date | null;
  attempts: number;
  deposited_at: Date;
  terminal_reason: string | null;
}

/**
 * Terminal the PENDING + UNLOCKED jobs matching `where` (a disabled/left group's
 * links, a producer cancel, …): row -> state=not_delivered + reason, durable
 * jobTombstone finalState=cancelled. THE single home for the cancel-tombstone write.
 * M2-safe: updateMany the still pending+unlocked rows FIRST, then re-read by the
 * just-set `reason` to tombstone — a job leased between the two never gets an orphan
 * tombstone, and re-runs stay idempotent (skipDuplicates). Returns the cancelled ids.
 */
export async function terminalPendingJobs(
  tx: Prisma.TransactionClient,
  accountId: string,
  where: Prisma.JobWhereInput,
  reason: string,
): Promise<string[]> {
  const upd = await tx.job.updateMany({
    where: { accountId, ...where, state: "pending", lockedBy: null },
    data: { state: "not_delivered", terminalReason: reason },
  });
  if (upd.count === 0) return [];
  const cancelled = await tx.job.findMany({
    where: { accountId, ...where, state: "not_delivered", terminalReason: reason },
    select: { jobId: true },
  });
  await tx.jobTombstone.createMany({
    data: cancelled.map((j) => ({ jobId: j.jobId, accountId, finalState: "cancelled" as const })),
    skipDuplicates: true,
  });
  return cancelled.map((j) => j.jobId);
}

/**
 * Per-group status of a batch's jobs (batch_id = campaign_id OR blast_id). Read of
 * the `job` table — owned by the queue engine — for status projections (e.g. the
 * quick-blast aggregate composed by BlastStore.getBlast). Includes STILL-PENDING
 * groups (a dispatch row only exists once claimed), which the aggregate needs.
 * RLS-scoped.
 */
export async function jobStatusesByBatch(
  accountId: string,
  batchId: string,
  db: PrismaClient,
): Promise<
  Array<{
    groupId: string;
    state: "pending" | "cancelled" | "delivered" | "not_delivered";
    terminalReason: string | null;
  }>
> {
  return withAccount(
    accountId,
    (tx) =>
      tx.job.findMany({
        where: { accountId, batchId },
        select: { groupId: true, state: true, terminalReason: true },
      }),
    db,
  );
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
  // deposit — idempotent + tombstone-check (the job is born pending + claimable)
  // ───────────────────────────────────────────────────────────────────────

  async deposit(envelope: Job): Promise<DepositResult> {
    const now = this.now();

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
        //    throwing. The job is born pending + claimable (no schedule stamp —
        //    the GCRA gate owns the window/interval at claim time). round_key is
        //    null here (a direct deposit is its own atomic unit).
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
              // NO policy → SQL NULL (DbNull), NOT JSON 'null' (JsonNull) — else
              // reserveBlast's `blast_policy IS NULL` free-pass never matches.
              blastPolicy: envelope.blast_policy
                ? (envelope.blast_policy as Prisma.InputJsonValue)
                : Prisma.DbNull,
              state: "pending",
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

        // Only the PENDING + UNLOCKED targets are eligible — anything claimed or
        // already terminal belongs to the consumer (ack/nack) and goes to `ignored`.
        // terminalPendingJobs re-asserts state="pending"/lockedBy=null under the TX,
        // so a job claimed between this read and the write is NOT in cancelledIds.
        const eligible = targets.filter(
          (p) => p.state === "pending" && p.lockedBy === null,
        );
        const cancelledIds = eligible.length
          ? await terminalPendingJobs(
              tx,
              account_id,
              { jobId: { in: eligible.map((p) => p.jobId) } },
              "cancelled by producer",
            )
          : [];
        const cancelledSet = new Set(cancelledIds);

        const cancelled: JobId[] = [];
        const ignored: JobId[] = [];
        const feedback: TerminalFeedback[] = [];

        for (const p of targets) {
          if (cancelledSet.has(p.jobId)) {
            cancelled.push(p.jobId as JobId);
            feedback.push(
              buildFeedback(p, account_id, "not_delivered", "cancelled", now),
            );
          } else {
            ignored.push(p.jobId as JobId);
          }
        }

        return { cancelled, ignored, feedback };
      },
      this.db,
    );

    this.emitTerminals(out.feedback);
    return { cancelled: out.cancelled, ignored: out.ignored };
  }

  // ───────────────────────────────────────────────────────────────────────
  // reserveNext — the CAMPAIGN claim: per-ROUND GCRA gate + FIFO claim, ONE TX.
  // ───────────────────────────────────────────────────────────────────────
  //
  // TWO statements compose in a single withAccount transaction:
  //   PASSO 1 (gate): try to CLAIM a job of the campaign's CURRENT round. If the
  //     current round still has un-handed-out jobs in this chip's groups, we skip
  //     straight to PASSO 2. Otherwise PASSO 1 OPENS a NEW round (advances the GCRA
  //     TAT = next_allowed_at by intervalMs, evaluating the window in the account tz)
  //     and points current_round_key at the oldest pending round_key.
  //   PASSO 2 (claim): claim one pending job of current_round_key in the chip's
  //     covered groups, FIFO by (deposited_at, seq), INV.A + SKIP LOCKED.
  //
  // CADENCE INVARIANT: the gate's time comparisons MUST use Postgres `now()` (NOT
  // the injected this.now), so the row-lock serialization on the campaign row holds
  // ACROSS chips — two chips racing the gate see the same `now()` under the lock and
  // exactly one advances the TAT. `this.now` only stamps lease_expires_at (not a
  // cadence comparison). The window is wall-clock HH:MM in the account tz (passed as
  // `tz`); the window bounds are read from the campaign row, never injected as
  // absolute instants.

  async reserveNext(req: ReservationReq): Promise<Reservation | null> {
    if (req.coveredGroups.length === 0) return null;
    if (!req.campaignId || !req.tz) return null;
    const now = this.now();
    const leaseId = randomLeaseId();
    // lease_expires_at is computed in PG now() (not this.now+ttl) so it aligns with
    // the gate's PG clock — the reaper compares lease_expires_at against now() too.
    const ttlMs = req.lease_ttl_ms ?? LEASE_TTL_MS;
    const campaignId = req.campaignId;
    const tz = req.tz;

    try {
      return await withAccount(
        req.account_id,
        async (tx) => {
          // PASSO 1 — OPEN a new round (gate). Only fires when the current round is
          // fully handed out (no pending+unlocked job of current_round_key) AND a
          // newer round_key exists AND the window is open AND now() >= the TAT.
          // Advances next_allowed_at = GREATEST(now, COALESCE(tat, now)) + interval.
          // Returns 0 rows when the gate is denied or the current round still has
          // work (PASSO 2 then drains it free). NOTE: now() is PG now() under the
          // campaign row lock (cadence serialization across chips).
          await tx.$executeRaw`
            UPDATE campaign c SET
              next_allowed_at = GREATEST(now() AT TIME ZONE 'UTC', COALESCE(c.next_allowed_at, now() AT TIME ZONE 'UTC')) + (c.interval_ms||' milliseconds')::interval,
              current_round_key = (
                SELECT j.round_key FROM job j
                WHERE j.batch_id = c.id AND j.source = 'campaign' AND j.state = 'pending'
                  AND j.locked_by IS NULL
                  AND j.round_key IS DISTINCT FROM c.current_round_key
                  -- COVERAGE: only OPEN a round this chip can contribute to (a job in
                  -- its covered groups with no in-flight on the same group). Without
                  -- this a chip could advance the TAT for a round it sends nothing of.
                  AND j.group_id = ANY(${req.coveredGroups}::text[])
                  AND NOT EXISTS (
                    SELECT 1 FROM job x WHERE x.group_id = j.group_id
                      AND x.state = 'pending' AND x.locked_by IS NOT NULL
                  )
                -- MANUAL QUEUE ORDER: the next round to open is the lowest queue_rank
                -- (the Fila tab's order; reorder permutes ranks). deposited_at/seq are
                -- the tiebreaker + fallback for any unranked row (NULLS LAST).
                ORDER BY j.queue_rank NULLS LAST, j.deposited_at, j.seq LIMIT 1
              ),
              updated_at = now()
            WHERE c.id = ${campaignId} AND c.status = 'active'
              -- WINDOW gate: NULL window = 24/7 (always open); start < end = daytime
              -- [start,end); start > end = OVERNIGHT (wraps midnight: >= start OR < end).
              -- End is EXCLUSIVE. (zod rejects start == end at create/edit.)
              AND (
                c."window" IS NULL
                OR CASE
                     WHEN (c."window"->>'start')::time < (c."window"->>'end')::time
                       THEN (now() AT TIME ZONE ${tz})::time >= (c."window"->>'start')::time
                        AND (now() AT TIME ZONE ${tz})::time <  (c."window"->>'end')::time
                     ELSE (now() AT TIME ZONE ${tz})::time >= (c."window"->>'start')::time
                        OR (now() AT TIME ZONE ${tz})::time <  (c."window"->>'end')::time
                   END
              )
              -- week_days gate (empty = all days). dow = 0=Sun..6=Sat (matches
              -- estimate.ts/dayActive and the daysOfWeek int[] @map("week_days")).
              AND (cardinality(c.week_days) = 0 OR extract(dow FROM (now() AT TIME ZONE ${tz}))::int = ANY(c.week_days))
              AND (now() AT TIME ZONE 'UTC') >= COALESCE(c.next_allowed_at, '-infinity'::timestamp)
              -- GUARD: current round fully handed out (don't orphan a round's other
              -- groups). Counts ONLY eligible-group jobs — the SAME sqlGroupEligible
              -- rule PASSO 2's claim uses — so a stale job of a now-INELIGIBLE group
              -- (chip left / group disabled), which the claim can NEVER take, can't
              -- keep the round "open" forever and STALL the campaign. Both steps must
              -- measure the round with the same ruler. (Canonical rule: contracts groups.ts.)
              AND NOT EXISTS (
                SELECT 1 FROM job j
                  JOIN "group" g ON g.id = j.group_id AND ${Prisma.raw(sqlGroupEligible("g"))}
                WHERE j.batch_id = c.id AND j.source = 'campaign'
                  AND j.state = 'pending' AND j.locked_by IS NULL
                  AND j.round_key = c.current_round_key
              )
              -- EXISTS a newer round this chip can OPEN AND contribute to (same
              -- coverage predicate as the round-pick subquery, so the gate never
              -- advances the TAT for a round whose groups this chip doesn't cover).
              AND EXISTS (
                SELECT 1 FROM job j WHERE j.batch_id = c.id AND j.source = 'campaign'
                  AND j.state = 'pending' AND j.locked_by IS NULL
                  AND j.round_key IS DISTINCT FROM c.current_round_key
                  AND j.group_id = ANY(${req.coveredGroups}::text[])
                  AND NOT EXISTS (
                    SELECT 1 FROM job x WHERE x.group_id = j.group_id
                      AND x.state = 'pending' AND x.locked_by IS NOT NULL
                  )
              )
          `;

          // PASSO 2 — CLAIM one job of the CURRENT round in the chip's covered
          // groups (INV.A + FIFO + SKIP LOCKED). Drains all N group-jobs of the
          // open round without re-advancing the gate (the gate only moves when a
          // NEW round_key is opened in PASSO 1).
          const rows = await tx.$queryRaw<JobRow[]>`
            WITH cand AS (
              SELECT j.job_id FROM job j JOIN campaign c ON c.id = j.batch_id
                -- GROUP-ELIGIBILITY GUARD: never claim a job whose group is not an
                -- eligible dispatch target — state+membership+enabled. A disabled
                -- group is INERT, and a membership='left'/'full' group (the chip
                -- left it / it's full) must not fire stale pending jobs either.
                -- Canonical rule: @divulga/contracts groups.ts (sqlGroupEligible).
                JOIN "group" g ON g.id = j.group_id AND ${Prisma.raw(sqlGroupEligible("g"))}
              WHERE j.batch_id = ${campaignId} AND j.source = 'campaign'
                AND j.state = 'pending' AND j.locked_by IS NULL
                AND j.round_key = c.current_round_key
                AND j.group_id = ANY(${req.coveredGroups}::text[])
                -- WINDOW re-check: no NEW claim once the window is closed (the in-flight
                -- ones finish ~2s; backlog of an open round resumes next window). Same
                -- NULL/daytime/overnight predicate as PASSO 1 (NULL = 24/7 always open).
                AND (
                  c."window" IS NULL
                  OR CASE
                       WHEN (c."window"->>'start')::time < (c."window"->>'end')::time
                         THEN (now() AT TIME ZONE ${tz})::time >= (c."window"->>'start')::time
                          AND (now() AT TIME ZONE ${tz})::time <  (c."window"->>'end')::time
                       ELSE (now() AT TIME ZONE ${tz})::time >= (c."window"->>'start')::time
                          OR (now() AT TIME ZONE ${tz})::time <  (c."window"->>'end')::time
                     END
                )
                -- INVARIANT A: ≤1 in-flight per group (self-releasing predicate).
                AND NOT EXISTS (
                  SELECT 1 FROM job x WHERE x.group_id = j.group_id
                    AND x.state = 'pending' AND x.locked_by IS NOT NULL
                )
              ORDER BY j.deposited_at, j.seq
              FOR UPDATE OF j SKIP LOCKED LIMIT 1
            )
            UPDATE job
            SET locked_by = ${req.chip}, lease_id = ${leaseId},
                lease_expires_at = (now() AT TIME ZONE 'UTC') + (${ttlMs}||' milliseconds')::interval,
                attempts = attempts + 1,
                updated_at = ${now}
            FROM cand WHERE job.job_id = cand.job_id
            RETURNING job.job_id, job.account_id, job.group_id, job.source,
                      job.batch_id, job.rate_key, job.post, job.blast_policy,
                      job.state, job.locked_by, job.lease_id,
                      job.lease_expires_at, job.attempts, job.deposited_at,
                      job.terminal_reason
          `;

          const row = rows[0];
          if (!row) return null;

          return await this.applySeam(tx, row, req);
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
  // reserveBlast — the QUICK-BLAST claim: FIFO + INV.A + the job's own
  // blast_policy.window/week_days, but NO campaign gate (a blast has no campaign
  // row). Tried FIRST each tick so a denied campaign gate never starves a ready
  // blast. The window is evaluated in the account tz at claim time.
  // ───────────────────────────────────────────────────────────────────────

  async reserveBlast(req: ReservationReq): Promise<Reservation | null> {
    if (req.coveredGroups.length === 0) return null;
    if (!req.tz) return null;
    const now = this.now();
    const leaseId = randomLeaseId();
    const leaseExpires = new Date(
      now.getTime() + (req.lease_ttl_ms ?? LEASE_TTL_MS),
    );
    const tz = req.tz;

    try {
      return await withAccount(
        req.account_id,
        async (tx) => {
          // FIFO claim of the oldest pending quick_blast job in covered groups,
          // INV.A + SKIP LOCKED. The window/week_days come from the job's own
          // blast_policy (null policy = free-pass, always claimable). NOTE: the
          // weekday compare uses Postgres day-of-week (extract(dow)=0..6 Sun..Sat),
          // matching the producer's 0=Sun..6=Sat convention. now() in the account
          // tz drives both the window and the weekday.
          const rows = await tx.$queryRaw<JobRow[]>`
            WITH cand AS (
              SELECT j.job_id FROM job j
                -- GROUP-ELIGIBILITY GUARD: never claim a job whose group is not an
                -- eligible dispatch target — state+membership+enabled. A disabled
                -- group is INERT, and a membership='left'/'full' group (the chip
                -- left it / it's full) must not fire stale pending jobs either.
                -- Canonical rule: @divulga/contracts groups.ts (sqlGroupEligible).
                JOIN "group" g ON g.id = j.group_id AND ${Prisma.raw(sqlGroupEligible("g"))}
              WHERE j.account_id = ${req.account_id} AND j.source = 'quick_blast'
                AND j.state = 'pending' AND j.locked_by IS NULL
                AND j.group_id = ANY(${req.coveredGroups}::text[])
                AND (
                  -- free-pass: no policy. Accept SQL NULL AND jsonb 'null' (a
                  -- JSON-null slipped in via Prisma.JsonNull historically) so a
                  -- policy-less blast is never silently stuck unclaimable.
                  j.blast_policy IS NULL
                  OR jsonb_typeof(j.blast_policy) = 'null'
                  OR (
                    (now() AT TIME ZONE ${tz})::time >= (j.blast_policy->'window'->>'start')::time
                    AND (now() AT TIME ZONE ${tz})::time <  (j.blast_policy->'window'->>'end')::time
                    AND (
                      jsonb_array_length(COALESCE(j.blast_policy->'week_days','[]'::jsonb)) = 0
                      OR (j.blast_policy->'week_days') @> to_jsonb(extract(dow FROM (now() AT TIME ZONE ${tz}))::int)
                    )
                  )
                )
                -- INVARIANT A: ≤1 in-flight per group (self-releasing predicate).
                AND NOT EXISTS (
                  SELECT 1 FROM job x WHERE x.group_id = j.group_id
                    AND x.state = 'pending' AND x.locked_by IS NOT NULL
                )
              ORDER BY j.deposited_at, j.seq
              FOR UPDATE OF j SKIP LOCKED LIMIT 1
            )
            UPDATE job
            SET locked_by = ${req.chip}, lease_id = ${leaseId},
                lease_expires_at = ${leaseExpires}, attempts = attempts + 1,
                updated_at = ${now}
            FROM cand WHERE job.job_id = cand.job_id
            RETURNING job.job_id, job.account_id, job.group_id, job.source,
                      job.batch_id, job.rate_key, job.post, job.blast_policy,
                      job.state, job.locked_by, job.lease_id,
                      job.lease_expires_at, job.attempts, job.deposited_at,
                      job.terminal_reason
          `;

          const row = rows[0];
          if (!row) return null;

          return await this.applySeam(tx, row, req);
        },
        this.db,
      );
    } catch (e) {
      if (e instanceof CleanRollback) return null;
      throw e;
    }
  }

  /**
   * Shared transactional SEAM for the claim paths: assembles the Reservation from
   * the leased row and runs the consumer's `onReserve` hook (atomic dispatch —
   * balance debit + dispatch INSERT) inside the SAME TX. Returning `{abort:true}`
   * → clean rollback (becomes null outside the TX); throwing → aborts + propagates.
   */
  private async applySeam(
    tx: Prisma.TransactionClient,
    row: JobRow,
    req: ReservationReq,
  ): Promise<Reservation> {
    const reservation = rowToReservation(row);
    if (req.onReserve) {
      const r = await req.onReserve(tx, reservation);
      if (r?.abort) throw new CleanRollback();
    }
    return reservation;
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
 * Maps a raw row to the queue's `QueueJob` (the contract envelope).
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
