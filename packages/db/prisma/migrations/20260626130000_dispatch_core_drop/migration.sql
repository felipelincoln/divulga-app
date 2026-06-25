-- Phase 6 destructive cleanup: drop the dead per-lane-lease + rate-key-release +
-- sub_state/available_at machinery (replaced by the claim/lease/reaper core).

DROP TABLE "lane_lease";
DROP TABLE "rate_key_release";

-- Old per-rate_key gating index (confirmed name via \d job).
DROP INDEX IF EXISTS "job_rate_key_available_at_idx";

-- Drop the dead job columns. sub_state MUST be dropped BEFORE the enum type.
ALTER TABLE "job" DROP COLUMN "sub_state";
ALTER TABLE "job" DROP COLUMN "available_at";

DROP TYPE "JobSubState";
