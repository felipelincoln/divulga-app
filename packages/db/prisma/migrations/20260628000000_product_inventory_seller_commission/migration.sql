-- AlterTable: seller's Comissão Extra (sellerCommissionRate) on the product catalog.
ALTER TABLE "product_inventory" ADD COLUMN "seller_commission_rate" DECIMAL(12,4);
