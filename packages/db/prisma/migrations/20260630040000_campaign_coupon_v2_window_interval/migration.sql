-- Campaigns close (Fatia 1) — multi-coupon (CouponV2 join), optional window
-- (null = 24/7), and the interval display unit. ADDITIVE: keeps the legacy
-- Campaign.coupon_id for now; it is dropped in a later migration once the assembly
-- reads the V2 coupon set. See branch feat/campaigns-close.

-- ── interval display unit (canonical value stays interval_ms) ──────────────────
CREATE TYPE "IntervalUnit" AS ENUM ('seconds', 'minutes');

ALTER TABLE "campaign"
  ADD COLUMN "interval_unit" "IntervalUnit" NOT NULL DEFAULT 'minutes';

-- ── window optional (null = 24/7; a window may also cross midnight) ────────────
ALTER TABLE "campaign" ALTER COLUMN "window" DROP NOT NULL;

-- ── campaign ↔ coupon_v2 join (N eligible coupons per campaign) ────────────────
CREATE TABLE "campaign_coupon_v2" (
  "campaign_id"  TEXT NOT NULL,
  "coupon_v2_id" TEXT NOT NULL,
  "account_id"   TEXT NOT NULL,
  "created_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_coupon_v2_pkey" PRIMARY KEY ("campaign_id", "coupon_v2_id")
);

ALTER TABLE "campaign_coupon_v2"
  ADD CONSTRAINT "campaign_coupon_v2_campaign_id_fkey"
  FOREIGN KEY ("campaign_id") REFERENCES "campaign"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_coupon_v2"
  ADD CONSTRAINT "campaign_coupon_v2_coupon_v2_id_fkey"
  FOREIGN KEY ("coupon_v2_id") REFERENCES "coupon_v2"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_coupon_v2"
  ADD CONSTRAINT "campaign_coupon_v2_account_id_fkey"
  FOREIGN KEY ("account_id") REFERENCES "account"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "campaign_coupon_v2_coupon_v2_id_idx" ON "campaign_coupon_v2"("coupon_v2_id");
CREATE INDEX "campaign_coupon_v2_account_id_idx" ON "campaign_coupon_v2"("account_id");

-- RLS (parity with the other tenant tables; only enforced under a NON-SUPERUSER role).
ALTER TABLE "campaign_coupon_v2" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaign_coupon_v2" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "campaign_coupon_v2"
  USING ("account_id" = current_setting('app.account_id', true))
  WITH CHECK ("account_id" = current_setting('app.account_id', true));
