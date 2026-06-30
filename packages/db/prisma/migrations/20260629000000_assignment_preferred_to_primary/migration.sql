-- Coverage rule change: ONE primary chip per group (renamed from "preferred"),
-- and the fallback is no longer a designated chip — ANY eligible participant
-- covers when the primary is down (failover computed at runtime in
-- Assigner.chipLanes). So: rename preferred_chip_id -> primary_chip_id and DROP
-- the now-obsolete fallback_chip_id. RENAME preserves the derived data; even a
-- loss would be harmless (Assigner.recalculate rebuilds group_assignment).

-- group_assignment: rename primary, drop the designated fallback.
ALTER TABLE "group_assignment" RENAME COLUMN "preferred_chip_id" TO "primary_chip_id";
ALTER TABLE "group_assignment" DROP COLUMN "fallback_chip_id";

-- group: the mirror column + its FK and index (keep names in sync w/ Prisma defaults).
ALTER TABLE "group" RENAME COLUMN "preferred_chip_id" TO "primary_chip_id";
ALTER TABLE "group" RENAME CONSTRAINT "group_preferred_chip_id_fkey" TO "group_primary_chip_id_fkey";
ALTER INDEX "group_account_id_preferred_chip_id_idx" RENAME TO "group_account_id_primary_chip_id_idx";
