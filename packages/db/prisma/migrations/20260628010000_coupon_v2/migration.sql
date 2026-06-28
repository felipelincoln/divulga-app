-- CUPOM NOVO (CouponV2) — biblioteca por-tenant, FOUNDATION (ainda não ligado a nada).
-- Aditivo: o `coupon` legado fica intocado; coexistem até o redesign de templates.

-- CreateEnum
CREATE TYPE "CouponKind" AS ENUM ('fixed', 'percentage');

-- CreateTable
CREATE TABLE "coupon_v2" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "CouponKind" NOT NULL,
    "value" DECIMAL(12,2) NOT NULL,
    "max_discount" DECIMAL(12,2),
    "min_purchase" DECIMAL(12,2),
    "valid_until" TIMESTAMP(3),
    "only_official_store" BOOLEAN NOT NULL DEFAULT false,
    "archived_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "coupon_v2_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "coupon_v2_account_id_archived_at_idx" ON "coupon_v2"("account_id", "archived_at");

-- AddForeignKey
ALTER TABLE "coupon_v2" ADD CONSTRAINT "coupon_v2_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Row-Level Security: o loop DO $$ do init (20260625120000) só cobriu as tabelas de
-- então; tabela nova precisa de ENABLE + FORCE + policy account_isolation explícita
-- (text=text via current_setting, fail-closed quando app.account_id não está setado).
ALTER TABLE "coupon_v2" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "coupon_v2" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "coupon_v2"
  USING (account_id = current_setting('app.account_id', true))
  WITH CHECK (account_id = current_setting('app.account_id', true));
