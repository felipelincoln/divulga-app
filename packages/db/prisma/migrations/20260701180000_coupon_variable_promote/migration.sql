-- Promote coupon/variable V2 → canonical; drop legacy dead code (no trace).
-- Legacy `coupon`, `variable`, `variable_value` tables were EMPTY (verified) — no data loss.
-- Part A: drop legacy coupon (+ campaign.coupon_id/coupon_snapshot) + variable/variable_value + old enums.
-- Part B: rename *_v2 tables/columns/constraints/indexes to the canonical names.
-- Part A: drop legacy coupon + variable + enums
ALTER TABLE "campaign" DROP CONSTRAINT IF EXISTS "campaign_coupon_id_fkey";
ALTER TABLE "campaign" DROP COLUMN IF EXISTS "coupon_id";
ALTER TABLE "campaign" DROP COLUMN IF EXISTS "coupon_snapshot";
DROP TABLE IF EXISTS "variable_value";
DROP TABLE IF EXISTS "variable";
DROP TABLE IF EXISTS "coupon";
DROP TYPE IF EXISTS "CouponType";
DROP TYPE IF EXISTS "CouponStatus";

-- Part B: rename coupon_v2 -> coupon
ALTER TABLE "coupon_v2" RENAME TO "coupon";
ALTER TABLE "coupon" RENAME CONSTRAINT "coupon_v2_pkey" TO "coupon_pkey";
ALTER TABLE "coupon" RENAME CONSTRAINT "coupon_v2_account_id_fkey" TO "coupon_account_id_fkey";
ALTER INDEX "coupon_v2_account_id_archived_at_idx" RENAME TO "coupon_account_id_archived_at_idx";

-- rename variable_v2 -> variable
ALTER TABLE "variable_v2" RENAME TO "variable";
ALTER TABLE "variable" RENAME CONSTRAINT "variable_v2_pkey" TO "variable_pkey";
ALTER TABLE "variable" RENAME CONSTRAINT "variable_v2_account_id_fkey" TO "variable_account_id_fkey";
ALTER INDEX "variable_v2_account_id_name_key" RENAME TO "variable_account_id_name_key";

-- rename campaign_coupon_v2 -> campaign_coupon (+ column)
ALTER TABLE "campaign_coupon_v2" RENAME TO "campaign_coupon";
ALTER TABLE "campaign_coupon" RENAME COLUMN "coupon_v2_id" TO "coupon_id";
ALTER TABLE "campaign_coupon" RENAME CONSTRAINT "campaign_coupon_v2_pkey" TO "campaign_coupon_pkey";
ALTER TABLE "campaign_coupon" RENAME CONSTRAINT "campaign_coupon_v2_campaign_id_fkey" TO "campaign_coupon_campaign_id_fkey";
ALTER TABLE "campaign_coupon" RENAME CONSTRAINT "campaign_coupon_v2_coupon_v2_id_fkey" TO "campaign_coupon_coupon_id_fkey";
ALTER TABLE "campaign_coupon" RENAME CONSTRAINT "campaign_coupon_v2_account_id_fkey" TO "campaign_coupon_account_id_fkey";
ALTER INDEX "campaign_coupon_v2_account_id_idx" RENAME TO "campaign_coupon_account_id_idx";
ALTER INDEX "campaign_coupon_v2_coupon_v2_id_idx" RENAME TO "campaign_coupon_coupon_id_idx";
