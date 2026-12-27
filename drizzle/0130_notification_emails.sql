-- The email channel's record.
--
-- The notification matrix has three channels: the journal, push and email. The journal is a row and push writes a
-- delivery row per device. Email had neither, because nothing sent it - and a switch that is on with no sender is a
-- promise the platform does not keep. This table is the record for the third channel: one row per attempt, with
-- the address it went to and what the relay said.
--
-- Additive and safe to re-run: one table and two indexes.
CREATE TABLE IF NOT EXISTS "notification_emails" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  -- Nullable with set null: a notification is pruned by the retention window, and the record that an email was
  -- sent is worth keeping after the row it was about is gone.
  "notification_id" uuid REFERENCES "notifications"("id") ON DELETE SET NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "to_address" text NOT NULL,
  -- SENT, FAILED or SKIPPED. SKIPPED carries why in error_code: no address, or a switch that is off.
  "status" text NOT NULL,
  "error_code" text,
  "error_message" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notification_emails_notification_idx" ON "notification_emails" ("notification_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notification_emails_user_idx" ON "notification_emails" ("user_id", "created_at");
