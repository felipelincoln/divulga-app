-- Drop the persisted avatar_url columns: superseded by the on-demand photo endpoints
-- (chips.photo / groups.photo via fetchChipPhotoUrl / fetchGroupPhotoUrl), which read
-- the live socket and let the web react-query-cache the result — no stale persisted
-- WA-CDN URLs, no worker populate.
ALTER TABLE "chip" DROP COLUMN IF EXISTS "avatar_url";
ALTER TABLE "group" DROP COLUMN IF EXISTS "avatar_url";
