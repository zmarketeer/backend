-- The signal keys Baileys keeps, beside the credentials.
--
-- Separate from `creds_sealed` because the two are written on different clocks: credentials change when
-- the link is made or refreshed, keys change constantly while messages move. One blob would mean
-- rewriting the credentials on every key update, and a failure in the middle of that is a link that
-- has to be paired again.
--
-- Sealed with the same WHATSAPP_CREDENTIAL_KEY, and never written to disk: the container has no
-- volume, so a file-backed auth state would be lost on the next deploy and the number would be logged
-- out by every release.

--> statement-breakpoint
ALTER TABLE "whatsapp_session" ADD COLUMN IF NOT EXISTS "keys_sealed" text;
