-- Thirty seconds in which a rotation may be replayed, so a page load that fires two refreshes does not
-- sign the brand out.
--
-- The API revokes the refresh token it was handed, which is right: one live refresh token per session.
-- But a browser fires several requests together, and when the access token has expired each of them
-- exchanges the same token. The first wins and revokes it, the rest are refused, and a refusal ends the
-- session. The client half of this is a single in-flight refresh; this is the server half, for the case
-- no client can cover: two replicas, or two clients, racing the same session.
--
-- The pair a rotation issued is sealed under the token that was spent, so the table alone cannot mint a
-- session and the replay is only available to a caller holding the token that was just revoked. One
-- generation back, thirty seconds, and nothing else: an older token, or the previous one after the
-- window, is reuse and is refused as it is today.

--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "grace_cipher" text;
--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "grace_until" timestamp with time zone;
