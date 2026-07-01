-- Remove the 'draft' CampaignStatus — every campaign is born active (habilitada).
-- Postgres can't DROP an enum value in place → migrate rows + swap the type.
UPDATE "campaign" SET "status" = 'active' WHERE "status" = 'draft';
ALTER TABLE "campaign" ALTER COLUMN "status" DROP DEFAULT;
ALTER TYPE "CampaignStatus" RENAME TO "CampaignStatus_old";
CREATE TYPE "CampaignStatus" AS ENUM ('active', 'paused', 'archived');
ALTER TABLE "campaign" ALTER COLUMN "status" TYPE "CampaignStatus" USING "status"::text::"CampaignStatus";
ALTER TABLE "campaign" ALTER COLUMN "status" SET DEFAULT 'active';
DROP TYPE "CampaignStatus_old";
