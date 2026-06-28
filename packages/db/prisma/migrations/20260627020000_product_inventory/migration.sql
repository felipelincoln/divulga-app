-- CreateTable
CREATE TABLE "product_inventory" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "canonical_product_id" TEXT NOT NULL,
    "shop_id" BIGINT NOT NULL,
    "item_id" BIGINT NOT NULL,
    "name" TEXT,
    "price_min" DECIMAL(12,2),
    "commission_rate" DECIMAL(12,4),
    "shop_name" TEXT,
    "image_url" TEXT,
    "thumb_storage_ref" TEXT,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_sent_at" TIMESTAMP(3),
    "times_sent" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_inventory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "product_inventory_account_id_last_sent_at_idx" ON "product_inventory"("account_id", "last_sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "product_inventory_account_id_canonical_product_id_key" ON "product_inventory"("account_id", "canonical_product_id");

-- AddForeignKey
ALTER TABLE "product_inventory" ADD CONSTRAINT "product_inventory_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_inventory" ADD CONSTRAINT "product_inventory_canonical_product_id_fkey" FOREIGN KEY ("canonical_product_id") REFERENCES "canonical_product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ────────────────────────────────────────────────────────────────────────────
-- Row-Level Security (multi-tenant isolation by account_id).
-- The init migration's `DO $$` loop (20260625120000) enabled RLS by enumerating
-- the tables that had an account_id column AT THAT TIME — it does NOT retro-apply
-- to tables created later. So a new per-account table must enable + force + create
-- the `account_isolation` policy EXPLICITLY, or it silently leaks cross-tenant.
-- Same predicate as every other domain table: text=text via current_setting,
-- which returns NULL when app.account_id is unset → fail-closed (no rows).
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE "product_inventory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "product_inventory" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "product_inventory"
  USING (account_id = current_setting('app.account_id', true))
  WITH CHECK (account_id = current_setting('app.account_id', true));
