-- A message the sender took back: the row stays, the words stop being served.
--
-- WhatsApp lets whoever sent a message delete it for everybody, and the library reports that as a protocol message
-- with type REVOKE. Until now that payload was dropped with the rest of the bookkeeping, so a message the sender
-- had taken back stayed fully readable in the console - the platform showing words their author had withdrawn.
--
-- Two parts, both additive and safe on a populated table:
--
--   * `revoked_at` and `revoked_by` on the message. Nullable with no default, so every existing row reads as "not
--     revoked", which is what those rows are. The pair moves together: a revoke with no author is half a fact, and
--     the check constraint refuses it.
--   * `whatsapp_message_revokes`, a row per revoke that arrived. The message row carries the state the console
--     reads; this table keeps the revokes that had no message to land on - a socket that was down, or a revoke that
--     crossed its message - so the fact is not lost when there is no row to mark.
ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "revoked_by" text;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_revoke_ck" CHECK (("revoked_at" IS NULL AND "revoked_by" IS NULL) OR ("revoked_at" IS NOT NULL AND "revoked_by" IN ('SENDER', 'PLATFORM')));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "whatsapp_message_revokes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "message_id" uuid REFERENCES "whatsapp_messages"("id") ON DELETE CASCADE,
  "provider_message_id" text NOT NULL,
  "line_number" text NOT NULL,
  "revoked_at" timestamp with time zone NOT NULL,
  "revoked_by" text NOT NULL,
  "recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "whatsapp_message_revokes_message_idx" ON "whatsapp_message_revokes" ("message_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "whatsapp_message_revokes_provider_idx" ON "whatsapp_message_revokes" ("line_number", "provider_message_id");
