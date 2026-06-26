-- GCRA gate redesign — replace round_at + the 3 cadence cursors + the release loop
-- with a per-campaign GCRA gate (next_allowed_at) + a per-round key (current_round_key),
-- and FIFO ordering by (deposited_at, seq). Single migration: dev/pre-launch clean break.

-- Campaign: GCRA gate fields replace the 3 round cursors.
ALTER TABLE "campaign" ADD COLUMN IF NOT EXISTS "next_allowed_at" TIMESTAMP(3);
ALTER TABLE "campaign" ADD COLUMN IF NOT EXISTS "current_round_key" TEXT;
ALTER TABLE "campaign" DROP COLUMN IF EXISTS "next_round_at";
ALTER TABLE "campaign" DROP COLUMN IF EXISTS "current_round_at";
ALTER TABLE "campaign" DROP COLUMN IF EXISTS "dispatch_gate_at";

-- Job: round_key (the round unit) + seq (monotonic FIFO tiebreaker) replace round_at.
ALTER TABLE "job" ADD COLUMN IF NOT EXISTS "round_key" TEXT;
ALTER TABLE "job" ADD COLUMN IF NOT EXISTS "seq" BIGSERIAL;
DROP INDEX IF EXISTS "job_group_id_round_at_idx";
ALTER TABLE "job" DROP COLUMN IF EXISTS "round_at";

-- Partial claim index (per-campaign FIFO) + per-group in-flight index (INVARIANT A).
CREATE INDEX IF NOT EXISTS "job_claim_fifo_idx" ON "job" ("account_id","batch_id","group_id","deposited_at","seq")
  WHERE "state" = 'pending' AND "locked_by" IS NULL;
CREATE INDEX IF NOT EXISTS "job_inflight_idx" ON "job" ("group_id")
  WHERE "state" = 'pending' AND "locked_by" IS NOT NULL;

-- Drop the vestigial reaper partial index — redundant with job_inflight_idx
-- (same WHERE locked_by IS NOT NULL; the reaper scans by lease_expires_at over the
-- in-flight set, which job_inflight_idx already covers for the hot path).
DROP INDEX IF EXISTS "job_reaper_idx";
