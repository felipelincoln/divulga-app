-- AlterTable: Loja Oficial (Shopee Mall) flag on the per-account product catalog.
ALTER TABLE "product_inventory" ADD COLUMN "is_official" BOOLEAN NOT NULL DEFAULT false;
