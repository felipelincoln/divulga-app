-- "Modo landing page" per invite link: when on, the public click opens an
-- intermediate landing page (group info + a continue button) instead of a direct 302
-- to WhatsApp. Ad platforms reject raw wa.me/chat.whatsapp.com links, so affiliates
-- need an interstitial. Additive: default false preserves the existing 302 behavior.
ALTER TABLE "invite_link" ADD COLUMN "landing_mode" BOOLEAN NOT NULL DEFAULT false;
