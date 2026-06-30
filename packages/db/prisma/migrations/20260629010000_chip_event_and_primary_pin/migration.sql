-- Registros: per-chip activity/event log (session drops with reason, sync, sends,
-- warmup, lifecycle). + the manual PRIMARY PIN on group_assignment (a user-chosen
-- primary the assigner respects). Additive only.

-- CreateEnum
CREATE TYPE "ChipEventType" AS ENUM ('session_open', 'session_qr', 'session_reconnect', 'session_drop', 'session_logged_out', 'session_parked', 'membership_sync', 'group_left', 'send', 'warmup_step', 'limit_reached', 'config_change', 'enabled', 'disabled');

-- AlterTable
ALTER TABLE "group_assignment" ADD COLUMN "pinned_chip_id" TEXT;

-- CreateTable
CREATE TABLE "chip_event" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "chip_id" TEXT NOT NULL,
    "type" "ChipEventType" NOT NULL,
    "detail" TEXT,
    "group_id" TEXT,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chip_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chip_event_account_id_chip_id_ts_idx" ON "chip_event"("account_id", "chip_id", "ts");

-- CreateIndex
CREATE INDEX "chip_event_account_id_ts_idx" ON "chip_event"("account_id", "ts");

-- AddForeignKey
ALTER TABLE "chip_event" ADD CONSTRAINT "chip_event_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
