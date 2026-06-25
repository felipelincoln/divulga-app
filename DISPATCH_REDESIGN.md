# DISPATCH CORE REDESIGN — Implementation Blueprint

Replace the per-lane-lease + epoch + parallel-heartbeat machinery (which deadlocked)
with a **claim/lease/reaper** core: one durable `job` queue, a per-job
visibility-timeout lease, a per-account reaper as the sole failover, and a
per-campaign **release step + dispatch gate** implementing the global inter-link
interval (INVARIANT C). Apply each phase in order; each ends with a VERIFY gate.

All line numbers below are the CURRENT positions verified against the working tree
(2026-06-25). Re-grep before editing if the tree has moved.

---

## 1. RESOLVED job→campaign linkage (the decision)

**A job maps to its campaign via `job.batch_id = campaign.id`, gated on `job.source = 'campaign'`.**
No new `campaign_id` column. Justification (verified in schema):

- `Job.batchId @map("batch_id")` is documented `// = campaign_id OU blast_id` (schema L832).
- `Campaign.id @default(uuid(7)) // = batch_id when source=campaign` (schema L474).
- `Source` enum = `{ campaign, quick_blast }` (schema L144–147).
- `@@index([batchId])` already exists (schema L854); the join is by `campaign.id` (PK) so it is index-served on both sides.

**Why not `campaign_link_status`:** `CampaignLinkStatus` has no `job_id` — it tracks an
inbound LINK per `(campaignId, canonicalProductId, cooldownCycle)`, not a job. It cannot
key a per-job gate. Rejected.

**Why not a new `campaign_id` FK column:** redundant with `batch_id`, requires a backfill
of every existing row, and adds an index. `batch_id` already carries the value. Rejected.

**The `source='campaign'` guard is load-bearing on EVERY join.** `batch_id` is a shared
namespace (campaign uuid OR blast_id). A `quick_blast` job's `batch_id` is a blast id with
**no campaign row**. So:

- Claim / release / gate JOINs are `LEFT JOIN campaign cmp ON cmp.id = j.batch_id AND j.source = 'campaign'`.
- INVARIANT C gating predicate is **conditional**: `(j.source <> 'campaign' OR <gate>)`.
- `quick_blast` jobs are **free pass**: `round_at = now` at ingestion, no campaign, no gate, claimable as soon as `round_at <= now()`.

---

## 2. PRISMA schema edits + MIGRATION SQL + apply commands

### 2a. `packages/db/prisma/schema.prisma` edits

**`model Job` (L824–857)** — add the lease/round columns, drop `subState` (LATER, Phase 6):

```prisma
model Job {
  jobId     String  @id @map("job_id")
  accountId String  @map("account_id")
  account   Account @relation(fields: [accountId], references: [id])
  groupId   String  @map("group_id")
  group     Group   @relation(fields: [groupId], references: [id])

  source  Source
  batchId String @map("batch_id") // = campaign_id OU blast_id
  rateKey String @map("rate_key")

  post        Json
  blastPolicy Json? @map("blast_policy")

  state JobState @default(pending)
  // subState  REMOVED in Phase 6 (after no code references it)

  // NEW dispatch-core columns
  roundAt        DateTime? @map("round_at")          // immutable round schedule (was available_at)
  lockedBy       String?   @map("locked_by")         // chip holding the lease
  leaseId        String?   @map("lease_id")          // random uuid per claim (anti-ABA CAS)
  leaseExpiresAt DateTime? @map("lease_expires_at")  // visibility-timeout deadline
  attempts       Int       @default(0)

  depositedAt    DateTime  @default(now()) @map("deposited_at")
  terminalReason String?   @map("terminal_reason")

  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  dispatch Dispatch?
  outbox   Outbox?

  @@index([groupId, depositedAt])
  // DROP @@index([rateKey, availableAt])
  @@index([batchId])
  @@index([accountId, state])
  // The partial claim/reaper indexes live in raw migration SQL (Prisma can't
  // express partial predicates). Optionally carry placeholder non-partial:
  @@index([groupId, roundAt])
  @@index([leaseExpiresAt])
  @@map("job")
}
```

Keep `availableAt` in the schema **only through Phase 6** so the round_at backfill can read it
in SQL, then drop it. (It is fine to drop it from the Prisma model in Phase 1 and rely on the
DB column for the backfill — Prisma ignores DB columns it doesn't map. To be safe, leave
`availableAt DateTime? @map("available_at")` in the model until Phase 6.)

**`model Campaign` (L473–539)** — add the two interval-clock columns; KEEP `nextRoundAt`/`intervalMs`/`window`/`daysOfWeek`:

```prisma
  nextRoundAt      DateTime? @map("next_round_at")     // KEEP (ingestion cursor)
  dispatchGateAt   DateTime? @map("dispatch_gate_at")  // NEW (interval clock)
  currentRoundAt   DateTime? @map("current_round_at")  // NEW (released-through round)
```

**DELETE (Phase 6, after code stops referencing):**
- `model LaneLease` (L1016–1033)
- `Account.laneLeases` (L277), `Chip.laneLeases` (L334), `Group.laneLease` (L416)
- `model RateKeyRelease` (L865–873), `Account.rateKeyReleases` (L271)
- `enum JobSubState` (L158–163), `Job.subState` (L839), `Job.availableAt` (L841)

### 2b. Migration mechanics (CONFIRMED flow — do NOT use `migrate dev`/`reset`)

The repo applies migrations out-of-band: `migrate diff` SQL → `docker exec psql` → `migrate resolve --applied`.
Existing rows in `_prisma_migrations` show `applied_steps_count=0`, the signature of `migrate resolve --applied`.
DB container = `divulga-postgres`; conn = `postgresql://divulga:divulga@localhost:5432/divulga`.
Naming convention (confirmed in `packages/db/prisma/migrations/`): `YYYYMMDDHHMMSS_name`.

**TWO migrations — additive first (Phase 1), destructive last (Phase 6):**

#### Migration A — `20260626120000_dispatch_core_add` (Phase 1)

`packages/db/prisma/migrations/20260626120000_dispatch_core_add/migration.sql`:

```sql
-- JOB: lease/round columns
ALTER TABLE "job" ADD COLUMN "round_at" TIMESTAMP(3);
ALTER TABLE "job" ADD COLUMN "locked_by" TEXT;
ALTER TABLE "job" ADD COLUMN "lease_id" TEXT;
ALTER TABLE "job" ADD COLUMN "lease_expires_at" TIMESTAMP(3);
ALTER TABLE "job" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;

-- BACKFILL round_at from the existing scheduling column (available_at).
UPDATE "job" SET "round_at" = "available_at" WHERE "round_at" IS NULL;

-- CAMPAIGN: interval-clock columns
ALTER TABLE "campaign" ADD COLUMN "dispatch_gate_at" TIMESTAMP(3);
ALTER TABLE "campaign" ADD COLUMN "current_round_at" TIMESTAMP(3);

-- PARTIAL INDEXES (claim + reaper)
CREATE INDEX "job_claim_idx" ON "job" ("group_id","round_at")
  WHERE "state" = 'pending' AND "locked_by" IS NULL;
CREATE INDEX "job_reaper_idx" ON "job" ("lease_expires_at")
  WHERE "locked_by" IS NOT NULL;
```

#### Migration B — `20260626130000_dispatch_core_drop` (Phase 6, AFTER code is live)

`packages/db/prisma/migrations/20260626130000_dispatch_core_drop/migration.sql`:

```sql
DROP TABLE "lane_lease";
DROP TABLE "rate_key_release";
DROP INDEX IF EXISTS "job_rateKey_availableAt_idx";   -- confirm real name via \d job
ALTER TABLE "job" DROP COLUMN "sub_state";
ALTER TABLE "job" DROP COLUMN "available_at";
DROP TYPE "JobSubState";   -- MUST be after DROP COLUMN sub_state
```

#### Apply commands (each migration)

```bash
# 1. (already done) edit schema.prisma
# 2. apply the hand-authored SQL out-of-band
docker exec -i divulga-postgres psql -U divulga -d divulga \
  < packages/db/prisma/migrations/20260626120000_dispatch_core_add/migration.sql
# 3. record it without a shadow-db diff
npx prisma migrate resolve --applied 20260626120000_dispatch_core_add
# 4. regenerate the client
npx prisma generate
```

> The partial-index predicates survive because `migrate resolve --applied` never diffs against
> the live DB. Do NOT run `prisma migrate dev`/`reset` (the DB can't be reset; WhatsApp re-pairing).

---

## 3. `packages/queue/src/queue.ts` — exact new functions

### 3a. `JobRow` interface (L46–61) — REWRITE

```ts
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
```

Add a module constant near the top of `QueueImpl`:

```ts
const LEASE_TTL_MS = 120_000; // visibility timeout of a claim
```

### 3b. `deposit` (L100–148) — drop initialGating, write `round_at`

Remove the `initialGating(...)` call (L102). In the `createMany.data` object (L121–136) **drop**
`subState`/`availableAt`; the producer supplies the round instant. Write `roundAt`:

```ts
async deposit(envelope: Job): Promise<DepositResult> {
  const now = this.now();
  return withAccount(envelope.account_id, async (tx) => {
    const ts = await tx.jobTombstone.findUnique({
      where: { jobId: envelope.job_id }, select: { jobId: true },
    });
    if (ts) return { result: "tombstoned", job_id: envelope.job_id };

    const ins = await tx.job.createMany({
      data: [{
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
        roundAt: envelope.round_at ?? now,   // free-pass jobs default to now
        depositedAt: now,
      }],
      skipDuplicates: true,
    });
    if (ins.count === 0) return { result: "duplicate", job_id: envelope.job_id };
    return { result: "deposited", job_id: envelope.job_id };
  }, this.db);
}
```

> NOTE: `Job` envelope (contracts) must surface `round_at`. If the contract has no such field,
> deposit always falls back to `now`; the canonical scheduling path is `jobRow()` in the
> pipeline (Phase 1c) which writes `roundAt` directly via `tx.job.createMany`, NOT through
> `queue.deposit`. Confirm which path the relay uses; the relay path must also write `roundAt`.

### 3c. `reserveNext` → CLAIM (L240–327) — REWRITE

```ts
async reserveNext(req: ReservationReq): Promise<Reservation | null> {
  if (req.coveredGroups.length === 0) return null;
  const now = this.now();
  const leaseId = randomLeaseId();
  const leaseExpires = new Date(now.getTime() + (req.lease_ttl_ms ?? LEASE_TTL_MS));

  try {
    return await withAccount(req.account_id, async (tx) => {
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
            -- INVARIANT C: campaign jobs gated by released round; blasts free-pass
            AND (j.source <> 'campaign'
                 OR (cmp.current_round_at IS NOT NULL
                     AND j.round_at <= cmp.current_round_at))
            -- INVARIANT A: <=1 in-flight per group (self-releasing predicate)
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

      // Transactional SEAM — UNCHANGED contract (balance debit + dispatch INSERT).
      if (req.onReserve) {
        const r = await req.onReserve(tx, reservation);
        if (r?.abort) throw new CleanRollback();
      }
      return reservation;
    }, this.db);
  } catch (e) {
    if (e instanceof CleanRollback) return null;
    throw e;
  }
}
```

> INVARIANT A is a self-releasing `NOT EXISTS` with no held lock — see Open Risk #1. The
> serial-per-chip loop (INVARIANT B) + the partial index make a same-group double-claim window
> negligible. If a stronger guarantee is required, prepend
> `await tx.$executeRaw\`SELECT pg_advisory_xact_lock(hashtextextended(${'group'}, 0))\``
> — but that needs a known group up front; the simplest correct option is to accept the window.
> Flagged in Open Risks.

### 3d. `ack` / `nack` / `terminalize` (L333–403) — add lease_id CAS

`ack`/`nack` must receive the caller's `lease_id`. Pass it through `ChipAck`/`ChipNack`
(Phase 5 widens the contract) — read `ack.lease_id` / `nack.lease_id`.

```ts
async ack(account_id: AccountId, ack: ChipAck): Promise<void> {
  await this.terminalize(account_id, ack.job_id, ack.lease_id,
    "delivered", "delivered", "consumer_ack", undefined);
}
async nack(account_id: AccountId, nack: ChipNack): Promise<void> {
  await this.terminalize(account_id, nack.job_id, nack.lease_id,
    "not_delivered", "not_delivered", "consumer_nack", nack.reason);
}

private async terminalize(
  account_id: AccountId, job_id: JobId, lease_id: string,
  jobState: "delivered" | "not_delivered",
  tombstoneFinalState: "delivered" | "not_delivered",
  cause: "consumer_ack" | "consumer_nack",
  reason: string | undefined,
): Promise<void> {
  const now = this.now();
  const feedback = await withAccount(account_id, async (tx) => {
    const p = await tx.job.findUnique({
      where: { jobId: job_id },
      select: { jobId: true, state: true, batchId: true, source: true },
    });
    if (!p) return null;
    if (p.state !== "pending") return null;
    // CAS: lease_id MUST match — a late ack from an expired-then-reclaimed lease
    // updates 0 rows (anti-ABA), never closing a job the new chip is mid-sending.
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
      data: { jobId: job_id, accountId: account_id,
              finalState: tombstoneFinalState, terminalizedAt: now },
    });
    return buildFeedback(p, account_id, jobState, cause, now, reason);
  }, this.db);
  if (feedback) this.emitTerminals([feedback]);
}
```

### 3e. `cancel` (L154–234) — switch sub_state→locked_by

- `findMany.select`: drop `subState`, add `lockedBy: true`.
- L188 visibility check: replace `p.subState === "on_lease"` with `p.lockedBy !== null`.
- CAS `updateMany.where`: replace `NOT: { subState: "on_lease" }` with `lockedBy: null`.
- CAS `data`: drop `subState: null` and `availableAt: null`; keep
  `state: "not_delivered", terminalReason: "cancelado pelo producer"`.

The "cancel vs consume race" comment stays valid: a row claimed between read and write now
has `locked_by` set → 0 rows updated → ignored.

### 3f. NEW `releaseRound` — INVARIANT C release step (per-campaign, ~1s)

One atomic, idempotent UPDATE per active campaign of the account. Advances `current_round_at`
to the MIN pending round whose round is due, gated by the dispatch clock; resets the gate on advance.

```ts
async releaseRound(account_id: AccountId): Promise<{ advanced: JobId[] }> {
  const now = this.now();
  return withAccount(account_id, async (tx) => {
    // Single statement per account: advance every campaign that may advance.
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
    return { advanced: rows.map((r) => r.id as unknown as JobId) };
  }, this.db);
}
```

> The `FROM due ... WHERE cmp.id = due.campaign_id` UPDATE re-reads each campaign row under the
> statement's row lock; two concurrent release ticks cannot double-advance because the second
> sees the new `current_round_at` and its `round_at > current_round_at` filter excludes the
> already-released round. Single-statement atomicity is sufficient — no explicit `FOR UPDATE`.

### 3g. NEW `advanceCampaignGate` — INVARIANT C anchor (on actual send)

```ts
async advanceCampaignGate(
  account_id: AccountId, campaign_id: string, sentRoundAt: Date,
): Promise<void> {
  const now = this.now();
  await withAccount(account_id, async (tx) => {
    // Set the gate on the FIRST actual send of the CURRENT round only.
    // intervalMs maps to DB col "intervalo_ms".
    await tx.$executeRaw`
      UPDATE campaign
      SET dispatch_gate_at = ${now} + (intervalo_ms * interval '1 millisecond'),
          updated_at = ${now}
      WHERE id = ${campaign_id}
        AND current_round_at = ${sentRoundAt}
        AND dispatch_gate_at IS NULL
    `;
  }, this.db);
}
```

Idempotent across concurrent sends of the same round: only the first send (gate IS NULL) wins.

### 3h. NEW `reapExpired` — the 3-way reaper (replaces reapStaleJobs/reapStaleLeases)

Keep the SAME 3-way branch as the old `Reaper.tick`, but the runner-side Reaper (Phase 4)
holds the dispatch-join logic. The simplest split: **leave the 3-way branching in
`Reaper` (domain)** and expose only a primitive here, OR move it into the queue. Per the
locked design we keep the dispatch branching in the **domain `Reaper`** (it already joins
`dispatch` + `daily_balance` + tombstone). So queue.ts does NOT add `reapExpired`; instead it
**deletes** `reapStaleJobs`/`reapStaleLeases` and the Reaper (Phase 4) issues the new
expired-lease SELECT + branch directly via `withAccount`. (This keeps balance/dispatch domain
logic out of the queue package, matching the existing architecture.)

> If you prefer the queue to own it, add `reapExpired(account_id)` here with the SELECT
> `state='pending' AND locked_by IS NOT NULL AND lease_expires_at < now() FOR UPDATE SKIP LOCKED`
> and the 3-way — but you'd have to inject the balance/dispatch deps. **Recommendation: keep it
> in the domain Reaper (Phase 4).**

### 3i. DELETE in queue.ts

- `acquireLaneLease` (L409–421), `renewLaneLease` (L423–448), `releaseLaneLease` (L450–473),
  `reapStaleLeases` (L475–492), `reapStaleJobs` (L494–518).
- `tickGating` (L524–560), `initialGating` (L612–621), `roundDue` (L592–598) — unless a test imports it.
- free fns `acquireLane` (L628–660), `acquireLaneIfPossible` (L668–688).
- the `LaneLease` import (L33) and any `LaneLease` reference.
- the heldLanes/epoch block inside reserveNext (handled by the rewrite in 3c).

### 3j. `packages/queue/src/types.ts`

- `ReservationReq` (L65–99): remove `owner` → `chip: ChipId`; remove `lanes` → `coveredGroups: GroupId[]`;
  remove `acquire_lease` (L78) and `lane_lease_ttl_ms` (L80); make `lease_ttl_ms?: number` optional; KEEP `onReserve`.
- `Reservation` (L101–119): remove `held_lanes`. KEEP `job, job_id, group_id, lease_id, lease_expires_at`.
- DELETE `LaneLease` interface (L126–132).
- `Queue` interface (L145–185): becomes

```ts
export interface Queue {
  deposit(envelope: Job): Promise<DepositResult>;
  cancel(account_id: AccountId, target: Cancellation): Promise<CancelResult>;
  reserveNext(req: ReservationReq): Promise<Reservation | null>;     // the claim
  ack(account_id: AccountId, ack: ChipAck): Promise<void>;           // ack carries lease_id
  nack(account_id: AccountId, nack: ChipNack): Promise<void>;        // nack carries lease_id
  releaseRound(account_id: AccountId): Promise<{ advanced: JobId[] }>;
  advanceCampaignGate(account_id: AccountId, campaign_id: string, sentRoundAt: Date): Promise<void>;
  onTerminal(cb: TerminalListener): Unsubscribe;
}
```

DELETE from the interface: `acquireLaneLease`, `renewLaneLease`, `releaseLaneLease`,
`reapStaleLeases`, `reapStaleJobs`, `tickGating`.

`rowToReservation` (L690–705): drop the `heldLanes` param and `held_lanes` field; read
`lease_id`/`lease_expires_at` from the row. `rowToJob` (L707–722) unchanged (still maps
`source → {campaign_id|blast_id}` from `batch_id`).

---

## 4. `runner.ts` + `reaper.ts` + `coverage.ts` edits

### 4a. `packages/domain/src/chips/runner.ts`

**Strip lane/epoch deps from `ChipRunnerDeps` (L30–84):**
- DELETE `laneLeaseTtlMs: number;` (L46–47, incl. comment).
- DELETE the entire `onHeldLanes?` member + its doc comment (L60–67).
- ADD a new optional dep (the on-send gate advance):

```ts
  /** Advance the per-campaign interval gate on an actual send (INVARIANT C). */
  advanceCampaignGate?: (
    campaignId: string | null, roundAt: Date | null, now: Date,
  ) => Promise<void>;
```

**Header comment (L1–12):** drop the "Owns: 1 set of lanes" and "Lane lease heartbeat runs in
parallel" lines (cosmetic).

**`consumptionTick` step 4 (L150–162):** remove `acquire_lease: true,` (L158) and
`lane_lease_ttl_ms: this.d.laneLeaseTtlMs,` (L159); rename `owner` → `chip` and `lanes` →
`coveredGroups`:

```ts
    const reservation = await this.d.queue.reserveNext({
      account_id: this.d.chip.accountId as AccountId,
      chip: this.d.chip.id,
      coveredGroups: this.d.lanes(),
      lease_ttl_ms: this.d.leaseTtlMs,
      onReserve: (tx, r) =>
        this.d.dispatchStore.dispatchInTx(tx, r, this.d.chip.id, day, now),
    });
```

**Step 5b (L170–173):** DELETE the comment block + `this.d.onHeldLanes?.(reservation.held_lanes);`.

**`send` success branch — add the gate advance after `registerSend` (L218):**

```ts
    this.retries.delete(jobId);
    this.d.cadence.registerSend(this.d.chip.id, this.now());
    // INVARIANT C anchor: set the campaign's interval gate on the first actual send
    // of the current round. Resilience: a throw must not escape the loop.
    try {
      const campaignId =
        reservation.job.source.type === "campaign"
          ? (reservation.job.source.campaign_id as unknown as string)
          : null;
      await this.d.advanceCampaignGate?.(
        campaignId, reservation.job.round_at ?? null, this.now(),
      );
    } catch (e) {
      console.error(`[runner] chip ${this.d.chip.id} advance-gate ${jobId}`, e);
    }
    this.d.onSendOk?.(this.d.chip.id);
    this.d.onAckConfirmed?.(jobId);
```

> `reservation.job` must surface `round_at`. Widen the queue `Job` type (and `rowToJob`) to
> carry `round_at` so `reservation.job.round_at` compiles. `quick_blast` → `campaignId=null` →
> the wiring's `advanceCampaignGate` no-ops (campaign_id null).

**`send` success ack — thread `lease_id` (L209–213):**

```ts
      await this.d.queue.ack(accountId as AccountId, {
        type: "ack",
        job_id: jobId,
        terminal: "delivered",
        lease_id: reservation.lease_id,
      });
```

**Both `nack` payloads (L253–258, L276–281):** add `lease_id: reservation.lease_id,`.

**KEEP unchanged:** session/cadence/balance gates, null early-return, BARRIER `markSendCalled`,
`transport.send` + try/catch, the `[send]` log, `markAckReceived`, retries map, the three error
branches (NotConnected revert; NotParticipant terminal nack + `onNotParticipant`; SendFailed
retry-to-cap), and the per-tick try/catch in `run()`.

**DELETE `packages/domain/src/chips/heartbeat.ts`** entirely (`LaneHeartbeat` + `HeartbeatDeps`).
Remove its export from the chips barrel (`packages/domain/src/chips/index.ts` or the package
`index.ts`).

### 4b. `packages/domain/src/chips/reaper.ts`

The Reaper becomes the SOLE failover. Edits:

- DELETE `freeLanes` field from `ReaperResult` (L41–42) and from the return (L177).
- DELETE section A: `const freeLanes = await this.queue.reapStaleLeases(...)` (L83).
- Section B expired query (L95–101): replace the predicate

```ts
        const expired = await tx.$queryRaw<ExpiredRow[]>`
          SELECT job_id, group_id FROM job
          WHERE account_id = ${accountId}
            AND state = 'pending'
            AND locked_by IS NOT NULL
            AND lease_expires_at < ${now}
          FOR UPDATE SKIP LOCKED
        `;
```

- 3-way branch (L103–151): KEEP semantics; swap the re-pool writes from `sub_state`/`available_at`
  to the lease columns:
  - **no dispatch (L109–116):** `UPDATE job SET locked_by=NULL, lease_id=NULL, lease_expires_at=NULL, terminal_reason=NULL, updated_at=${now} WHERE job_id=${p.job_id}` (KEEP `round_at`; state stays `pending`).
  - **dispatch && !send_called (L117–129):** KEEP the `daily_balance` revert (L119–122) + `DELETE FROM dispatch` (L123), then the SAME re-pool UPDATE as above.
  - **dispatch && send_called (L130–150):** KEEP close-DELIVERED + tombstone, but write
    `state='delivered', locked_by=NULL, lease_id=NULL, lease_expires_at=NULL, terminal_reason='dispatch_uncertain'`
    (drop `sub_state=NULL, available_at=NULL`). NEVER re-route.
- POST-COMMIT `dispatch_uncertain` notif loop (L156–161): KEEP.
- Coverage sweep section C (L163–174): KEEP, but `sweepCoverage` predicate must move to the
  boolean form (see 4c).

### 4c. `packages/domain/src/chips/coverage.ts` — `sweepCoverage`

The marker query (L66–83) currently keys on `p.sub_state = 'eligible'`. After the enum collapse,
"claimable in a group without coverage" becomes the boolean form. Replace L71–72:

```sql
          AND p.state = 'pending'
          AND p.locked_by IS NULL
          AND p.round_at <= ${now}
          AND p.source = 'campaign'
```

and DROP the `SET sub_state = 'awaiting_coverage'` write — there is no sub_state. The sweep now
needs another way to mark "discovered/closed". **Decision:** since `awaiting_coverage` no longer
exists, the sweep should CLOSE the orphan job terminally (it can never be claimed in a group with
no curated chip) by writing `state='not_delivered', terminal_reason='no_coverage'` instead of the
sub_state mark, then run the existing link-status decrement/close (L88–133) unchanged. This keeps
the `group_discovered` emit + link-status accounting intact and removes the dead `awaiting_coverage`
state. Verify the `group_discovered` gate query (in the notifications port) no longer references
`awaiting_coverage`; repoint it to `terminal_reason='no_coverage'` if it does.

> This is the one place the enum collapse changes semantics rather than mechanics. Validate the
> notification gate before deleting the enum (Phase 6).

---

## 5. `apps/workers/src/index.ts` edits

### 5a. DELETE

1. L79: drop `LaneHeartbeat` from the `@divulga/domain` import.
2. L132: delete `const LANE_LEASE_TTL_MS = 120_000;`.
3. L131: change `const LEASE_TTL_MS = 30_000;` → `const LEASE_TTL_MS = 120_000;` (the claim
   visibility timeout). Verify the runner's retry-to-cap timing fits within 120s.
4. L256: remove `heartbeat: LaneHeartbeat;` from `RunnerHandle`.
5. L637: delete `const epochByLane = new Map<string, number>();`.
6. L645 `leaseGuard`: de-epoch →
   `const leaseGuard = async (): Promise<boolean> => true;`
   (single-owner of the socket is no longer lease-coupled; INVARIANT A is enforced in-claim;
   `createTransport` at L659–667 still receives a `leaseGuard` thunk, so the transport signature
   is preserved).
7. L870–881: DELETE the entire `const heartbeat = new LaneHeartbeat({...})` block.
8. L913: remove `laneLeaseTtlMs: LANE_LEASE_TTL_MS,` from the `ChipRunner` ctor.
9. L946–949: remove the `onHeldLanes` callback from the `ChipRunner` ctor.
10. L953: delete `heartbeat.start();`.
11. L972: remove `heartbeat,` from the returned handle.
12. L999: delete `heartbeat.stop();` in `stop()` (else `stop()` throws → zombie socket).
13. `startGating` (L1051–1069): DELETE the function. At the wiring (≈L1944–1945) remove the
    `startGating(...)` call; at shutdown (≈L2011) remove `stopGating.stop();`.

### 5b. ADD `lanes`-fed `coveredGroups` (the claim's group source)

Unchanged source: `lanes: () => lanes` (L908) fed by `assigner.chipLanes` (groups where this
chip is `preferred_chip_id`). The runner passes `coveredGroups: this.d.lanes()`. Work is bound to
`group_id`, so any covering chip can re-claim a re-pooled job → correct failover.

### 5c. ADD the `advanceCampaignGate` dep to the ChipRunner ctor

```ts
    advanceCampaignGate: (campaignId, roundAt, now) =>
      campaignId && roundAt
        ? queue.advanceCampaignGate(accountId as AccountId, campaignId, roundAt)
        : Promise.resolve(),
```

### 5d. ADD the per-campaign RELEASE loop (replaces startGating)

```ts
export function startRelease(opts: {
  accountId: string;
  queue: Queue;
  intervalMs: number;
  signal: AbortSignal;
}): { stop: () => void } {
  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await opts.queue.releaseRound(opts.accountId as AccountId);
      } catch (e) {
        console.error(`[${APP_NAME}] release`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} };
}
```

Wire it in `startOrchestration` where `startGating` was (after the reaper), `intervalMs: 1_000`.

### 5e. KEEP the reaper loop

`startReaper` (L1016–1043, wired ≈L1942 @ `5_000`) stays as the SOLE failover; its
`reaper.tick` now runs the lease-expiry branch (Phase 4b). No wiring change in index.ts.

### 5f. Progress-based liveness (defense-in-depth)

Keep the `alive` flag + `isAlive()` (L959–967, L974) and the supervisor dead-loop branch
(≈L1765). Additionally add a `lastProgressAt` updated by the runner on each successful tick
(via an `onSendOk`-adjacent hook or a new `onProgress` dep), and make `isAlive()` also require
`now - lastProgressAt < threshold` when work is expected. The reaper remains the real failover;
this only catches a wedged-but-not-rejected loop faster.

---

## 6. DELETE LIST (consolidated)

| Artifact | Location | Phase |
|---|---|---|
| `LaneHeartbeat` / file | `packages/domain/src/chips/heartbeat.ts` + barrel export | 4 |
| `acquireLane`, `acquireLaneIfPossible`, `acquireLaneLease`, `renewLaneLease`, `releaseLaneLease`, `reapStaleLeases`, `reapStaleJobs` | `packages/queue/src/queue.ts` | 3 |
| `tickGating`, `initialGating`, `roundDue` | `packages/queue/src/queue.ts` | 3 |
| heldLanes/epoch block in `reserveNext`; `LaneLease` import | `packages/queue/src/queue.ts` | 3 |
| `LaneLease` type, `held_lanes`, `acquire_lease`, `lane_lease_ttl_ms`; interface methods above | `packages/queue/src/types.ts` | 3 |
| `epochByLane`, `onHeldLanes`/`onLoseLane` wiring, `LaneHeartbeat` construct/start/stop, `startGating` loop, `LANE_LEASE_TTL_MS`, leaseGuard's epoch dep | `apps/workers/src/index.ts` | 5 |
| `onHeldLanes`/`laneLeaseTtlMs` deps, step-5b held-lanes learning, `acquire_lease`/`lane_lease_ttl_ms` | `packages/domain/src/chips/runner.ts` | 4 |
| `freeLanes`, `reapStaleLeases` call | `packages/domain/src/chips/reaper.ts` | 4 |
| `model LaneLease` + relations (L277/334/416), `model RateKeyRelease` + relation (L271), `enum JobSubState`, `Job.subState`, `Job.availableAt`, `@@index([rateKey, availableAt])` | `schema.prisma` + Migration B | 6 |
| `rate_key_release` table, `lane_lease` table, `sub_state`/`available_at` columns, `JobSubState` type | DB (Migration B) | 6 |

---

## 7. IMPLEMENTATION PHASES (each independently verifiable)

### Phase 1 — Additive schema + migration A + producer round_at
- Edit `schema.prisma` (add Job/Campaign columns; KEEP everything else; add placeholder `@@index`).
- Author + apply Migration A (2b). `npx prisma generate`.
- `pipeline.ts jobRow()` (L526–549): replace `subState`/`availableAt: at` with `roundAt: at`
  (drop the `subState` and `availableAt` writes). `reserveRound` stays the round producer.
- `schedule.ts restampRounds` (L245) + any cadence-edit edge: repoint `available_at`/`sub_state`
  writes to `round_at`.
- **VERIFY:** `npx tsc -b` = 0 across all packages; `\d job` shows the 5 new columns + 2 partial
  indexes; `\d campaign` shows `dispatch_gate_at`/`current_round_at`; a fresh ingestion writes
  `round_at` = the round instant (SELECT round_at, available_at FROM job ORDER BY deposited_at DESC LIMIT 5).

### Phase 2 — Queue core (types + claim + ack/nack/cancel CAS + releaseRound + advanceCampaignGate)
- Rewrite `types.ts` (3j), `queue.ts` deposit/reserveNext/ack/nack/cancel (3b–3e), add
  `releaseRound`/`advanceCampaignGate` (3f/3g), DELETE lane fns + tickGating (3i).
- **VERIFY:** `npx tsc -b` = 0 for `@divulga/queue`; queue unit tests pass
  (`packages/queue/**/*.test.ts` — claim picks lowest `round_at`; INVARIANT A: a 2nd claim on a
  group with one in-flight returns null; INVARIANT C: a campaign job with `current_round_at` NULL
  is NOT claimable; ack with wrong `lease_id` updates 0 rows; releaseRound advances only when
  gate elapsed).

### Phase 3 — Contracts: lease_id on ChipAck/ChipNack
- `packages/contracts/src/feedback.ts`: add `lease_id: z.string()` to `chipAckSchema` (L27) and
  `chipNackSchema` (L34).
- **VERIFY:** `npx tsc -b` = 0; contracts tests pass.

### Phase 4 — Runner + reaper + coverage + delete heartbeat
- Apply 4a (runner), 4b (reaper), 4c (coverage). Delete `heartbeat.ts` + barrel export. Widen
  queue `Job`/`rowToJob` to carry `round_at`.
- **VERIFY:** `npx tsc -b` = 0 for `@divulga/domain`; domain tests pass (runner send-success path;
  the three error branches; reaper 3-way on an expired lease; coverage sweep closes a no-coverage
  campaign job).

### Phase 5 — Workers wiring
- Apply 5a–5f.
- **VERIFY:** `npx tsc -b` = 0 for `apps/workers`; the app boots (`pnpm --filter @divulga/workers dev`
  or the repo's start), no reference to LaneHeartbeat/epochByLane/startGating; a chip pairs and
  sends; release loop logs advance; reaper loop runs.

### Phase 6 — Destructive cleanup (only after Phase 5 is live and green)
- `grep -rn "sub_state\|subState\|available_at\|availableAt\|lane_lease\|LaneLease\|rate_key_release\|RateKeyRelease\|JobSubState\|tickGating\|reapStaleLeases\|reapStaleJobs\|acquireLane\|renewLaneLease\|releaseLaneLease\|on_lease\|awaiting_window\|awaiting_coverage"`
  across `packages/` + `apps/` → MUST be empty (except migration SQL).
- Delete the schema models/enum/columns/relations (2a DELETE list). Author + apply Migration B (2b).
  `npx prisma generate`.
- **VERIFY:** `npx tsc -b` = 0; `\d job` has no `sub_state`/`available_at`; `\dt` has no
  `lane_lease`/`rate_key_release`; `\dT` has no `JobSubState`; full app boots + sends.

### Phase 7 — Live failover e2e (the acceptance gate)
- 2 chips both covering ONE group; ingest a link (N=1 job for that group). Start sending; while
  a job is in-flight on chip A, kill chip A (close its socket / SIGKILL its session).
- **VERIFY:** chip A's lease lapses (`lease_expires_at < now`); within ≤ reaper interval (5s) the
  reaper re-pools (no dispatch / pre-send) OR closes DELIVERED (post-send, `dispatch_uncertain`);
  if re-pooled, chip B re-claims and delivers; the recipient sees exactly ONE message (deterministic
  `messageId = f(jobId)` dedupes any resend); no row ever has two `locked_by` chips.

---

## 8. TEST PLAN (4 pillars + catch-up-no-burst)

**Pillar A — INVARIANT A (≤1 in-flight per group):**
- Unit: insert 2 pending jobs in the same group; claim once (locked_by set); a 2nd `reserveNext`
  over the same `coveredGroups` returns null (the `NOT EXISTS` blocks it). After ack of the first,
  the 2nd becomes claimable.
- Concurrency (integration): N parallel claimers over a group with many pending jobs — assert at
  most ONE row has `locked_by IS NOT NULL` at any sampled instant (see Open Risk #1 for the
  optimistic window).

**Pillar B — INVARIANT B (serial per chip):** runner test — drive `consumptionTick` twice without
awaiting; assert the second tick does not start a send while the first's send is pending (the loop
is serial by construction; assert via a transport spy ordering).

**Pillar C — INVARIANT C (global per-campaign interval, anchored on actual send):**
- `releaseRound` with `current_round_at` NULL → advances to round1, `dispatch_gate_at` stays NULL.
- `advanceCampaignGate(round1, now)` → sets gate = now + intervalMs.
- `releaseRound` again BEFORE the gate elapses → no-op (round2 not released).
- advance the clock past the gate → `releaseRound` advances to round2 and resets gate NULL.
- Assert two distinct links never go out closer than `intervalMs` (wall-clock spacing of `[send]` logs).

**Pillar D — Failover/reaper 3-way:** unit per branch on an expired lease —
(a) no dispatch → re-pooled (locked_by/lease_id/lease_expires_at NULL, round_at kept, state pending);
(b) dispatch && !send_called → `daily_balance.consumed` decremented, dispatch deleted, re-pooled;
(c) dispatch && send_called → closed DELIVERED + tombstone, NEVER re-pooled.
Plus the lease_id CAS: a late ack from an expired-then-reclaimed lease updates 0 rows.

**Catch-up-no-burst invariant (the headline):**
- Schedule rounds 1..5 all with `round_at <= now`. Bring chips DOWN (sessionOpen=false) so nothing
  sends. Run `releaseRound` repeatedly across several intervals.
- ASSERT `current_round_at` advances to round1 ONCE (gate NULL → first advance allowed) then STALLS
  (no send → `dispatch_gate_at` stays NULL → the gate predicate
  `dispatch_gate_at IS NOT NULL AND now >= dispatch_gate_at` is false → no further advance). No
  accumulation.
- Bring chips UP. ASSERT sends march ONE round per `intervalMs` (each send sets the gate; the next
  release waits the full interval) — never a burst of all 5.

---

## OPEN RISKS

1. **INVARIANT A is optimistic (self-releasing NOT EXISTS, no held lock).** Two claimers can both
   pass the `NOT EXISTS` for the same group in the same instant; `FOR UPDATE OF j SKIP LOCKED`
   serializes only same-ROW contention, not same-GROUP across different candidate rows. The
   serial-per-chip loop (B) + partial index make the window negligible in the single-account
   topology, but it is NOT a hard guarantee. Mitigation if needed: a `pg_advisory_xact_lock` keyed
   on group at claim start (requires knowing the group; do it after the CTE selects the candidate's
   group, or accept the window). **Verify in the Pillar-A concurrency test.**

2. **`reservation.job.round_at` must be surfaced** on the queue `Job` type / `rowToJob`, or the
   runner's `advanceCampaignGate` won't compile (or silently no-ops). Couple this widening with
   Phase 1's column add.

3. **`intervalMs` maps to DB column `intervalo_ms`** (schema L501). `advanceCampaignGate` and any
   raw SQL touching the interval MUST read `intervalo_ms`, not `interval_ms`.

4. **`coverage.ts` semantic change** (4c): the dead `awaiting_coverage` sub_state is replaced by a
   terminal `no_coverage` close. The `group_discovered` notification gate query (in the
   notifications port) may still reference `awaiting_coverage` — find and repoint it BEFORE Phase 6,
   or the discovery notification breaks.

5. **Migration ordering** (two-phase): Migration A (additive) ships with Phases 1–5; Migration B
   (drops `sub_state`/`available_at`/`lane_lease`/`rate_key_release`/`JobSubState`) ships ONLY after
   the Phase-6 grep is empty. Dropping `JobSubState` requires `DROP COLUMN sub_state` first.

6. **`leaseGuard` de-coupling** (5a #6): collapsing it to `() => true` removes the lease-based
   single-owner-of-socket guarantee. Confirm the socket single-owner assumption no longer depends
   on a lane lease (it shouldn't — INVARIANT A is in-claim and work binds to group_id). If the
   transport relied on `leaseGuard` for split-brain prevention, that role is now the reaper's.

7. **`stop()` must not reference `heartbeat`** after removal (5a #12), or the DOWN/dead-loop
   teardown throws and leaves a zombie socket.

8. **Relay deposit path:** confirm whether the relay deposits via `queue.deposit` (needs `round_at`
   on the `Job` contract) or via the pipeline `jobRow()`. Whichever path the relay uses must write
   `round_at`, or relayed jobs are born with NULL `round_at` (treated as immediately claimable —
   acceptable for blasts, WRONG for campaign jobs that need round gating).
