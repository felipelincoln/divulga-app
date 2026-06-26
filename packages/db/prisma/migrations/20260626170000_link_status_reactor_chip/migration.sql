-- Reaction consistency: record WHICH chip applied the ⌛ (the cross-chip dedup
-- winner at ingestion) so the FINAL react (✅/⚠️/❌) goes out through the SAME chip
-- (on WhatsApp each account owns its own reaction — only that chip can transition
-- its ⌛). Fixes "⌛ stuck" when the reactor != the chip that later closed the link.
ALTER TABLE "campaign_link_status" ADD COLUMN IF NOT EXISTS "reactor_chip_id" TEXT;
