-- Dispatch-core ADDITIVE migration (Phase 1).
-- Adds the claim/lease/round columns + the per-campaign interval-clock columns
-- and the partial claim/reaper indexes. Nothing is dropped — the old
-- queue/runner code still reads available_at/sub_state this phase.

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

-- PLACEHOLDER non-partial indexes (mirror the prisma @@index placeholders).
CREATE INDEX "job_group_id_round_at_idx" ON "job" ("group_id", "round_at");
CREATE INDEX "job_lease_expires_at_idx" ON "job" ("lease_expires_at");

-- PARTIAL INDEXES (claim + reaper) — the hot paths.
CREATE INDEX "job_claim_idx" ON "job" ("group_id", "round_at")
  WHERE "state" = 'pending' AND "locked_by" IS NULL;
CREATE INDEX "job_reaper_idx" ON "job" ("lease_expires_at")
  WHERE "locked_by" IS NOT NULL;
