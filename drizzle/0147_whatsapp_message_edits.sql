-- What a message said before it was edited, and when it changed.
--
-- WhatsApp lets a message be edited after it is sent, and the library hands the edit over as a protocol message.
-- Until now that payload was dropped as bookkeeping, so a thread kept the text the message was first written with
-- and nothing recorded that it had changed - a record that can be quoted back wrongly.
--
-- Two parts, both additive and safe on a populated table:
--
--   * `whatsapp_messages.edited_at` is nullable with no default, so every existing row keeps working and reads as
--     "never edited", which is what those rows are: nothing recorded an edit for them.
--   * `whatsapp_message_edits` is a new table, so it starts empty and cannot collide with what is there.
--
-- A row per edit rather than a previous_body column: a message can be edited more than once, and one column would
-- keep only the second-to-last lie. `message_id` is nullable because an edit can arrive for a message this
-- deployment never stored - an orphan is a record that the edit happened, not a guess at what came before.
ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "edited_at" timestamp with time zone;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "whatsapp_message_edits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "message_id" uuid REFERENCES "whatsapp_messages"("id") ON DELETE CASCADE,
  "provider_message_id" text NOT NULL,
  "line_number" text NOT NULL,
  "previous_body" text,
  "previous_caption" text,
  "new_body" text DEFAULT '' NOT NULL,
  "new_caption" text,
  "edited_at" timestamp with time zone NOT NULL,
  "recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "whatsapp_message_edits_message_idx" ON "whatsapp_message_edits" ("message_id", "edited_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "whatsapp_message_edits_provider_idx" ON "whatsapp_message_edits" ("line_number", "provider_message_id", "edited_at");
