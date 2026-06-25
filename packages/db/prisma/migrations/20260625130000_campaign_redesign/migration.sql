-- AlterEnum
BEGIN;
CREATE TYPE "NotificationType_new" AS ENUM ('group_discovered', 'chip_dropped', 'chip_logged_out', 'chip_parked', 'shopee_keys_failed', 'dispatch_uncertain', 'revert_partial', 'resolution_unavailable', 'quota_near', 'group_without_admin_chip', 'group_deleted_pending');
ALTER TABLE "notification" ALTER COLUMN "type" TYPE "NotificationType_new" USING ("type"::text::"NotificationType_new");
ALTER TYPE "NotificationType" RENAME TO "NotificationType_old";
ALTER TYPE "NotificationType_new" RENAME TO "NotificationType";
DROP TYPE "public"."NotificationType_old";
COMMIT;

-- DropForeignKey
ALTER TABLE "campaign" DROP CONSTRAINT "campaign_template_id_fkey";

-- DropForeignKey
ALTER TABLE "template" DROP CONSTRAINT "template_account_id_fkey";

-- AlterTable
ALTER TABLE "account" DROP COLUMN "active_chips_window",
DROP COLUMN "entry_group_jid";

-- AlterTable
ALTER TABLE "campaign" DROP COLUMN "cooldown_duracao_override_ms",
DROP COLUMN "source",
DROP COLUMN "source_config",
DROP COLUMN "template_id",
ADD COLUMN     "entry_group_jid" TEXT,
ADD COLUMN     "template_body" TEXT NOT NULL,
ADD COLUMN     "template_validated" BOOLEAN NOT NULL DEFAULT false,
ALTER COLUMN "window" SET NOT NULL,
ALTER COLUMN "intervalo_ms" SET NOT NULL;

-- AlterTable
ALTER TABLE "job" DROP COLUMN "template_version";

-- DropTable
DROP TABLE "template";

-- DropEnum
DROP TYPE "CampaignSource";

-- CreateIndex
CREATE INDEX "campaign_account_id_entry_group_jid_idx" ON "campaign"("account_id", "entry_group_jid");

