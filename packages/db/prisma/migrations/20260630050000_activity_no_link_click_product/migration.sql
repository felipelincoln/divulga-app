-- Campaign activity feed: capture non-link messages + attribute clicks per product.

-- 1) New LinkStatus value for a message with no Shopee link.
ALTER TYPE "LinkStatus" ADD VALUE IF NOT EXISTS 'no_link';

-- 2) ClickEvent gains the product the clicked wrapper pointed to (per campaign×group×product).
ALTER TABLE "click_event"
  ADD COLUMN IF NOT EXISTS "canonical_product_id" TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS "click_event_batch_id_canonical_product_id_idx"
  ON "click_event" ("batch_id", "canonical_product_id");
