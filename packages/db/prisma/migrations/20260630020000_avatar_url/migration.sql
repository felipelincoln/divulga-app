-- Best-effort WhatsApp avatar URL on chips + groups (refreshed by the worker via the
-- transport's profilePictureUrl; the WA CDN URL expires, so it stays nullable and the
-- UI falls back to initials). Additive + nullable.
ALTER TABLE "chip" ADD COLUMN "avatar_url" TEXT;
ALTER TABLE "group" ADD COLUMN "avatar_url" TEXT;
