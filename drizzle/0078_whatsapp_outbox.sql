-- What the API asks the WhatsApp socket to send (board card #393).
--
-- The socket lives in the worker process, which holds the advisory lock on the link; the api cannot call it.
-- So a message is a row here: the api writes it, the worker sends it and records the outcome. Guarded like
-- every other migration: a table is created only when it is not already there, and nothing existing is touched.
CREATE TABLE IF NOT EXISTS "whatsapp_outbox" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Digits only, as the caller gave them. The JID is built at send time, not stored, so a formatting fix
  -- does not need a backfill of every row that ever queued.
  "to_phone" text NOT NULL,
  "body" text NOT NULL,
  "status" varchar(10) NOT NULL DEFAULT 'QUEUED',
  "attempts" integer NOT NULL DEFAULT 0,
  "failure_code" text,
  "failure_detail" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "sent_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "whatsapp_outbox_status_idx" ON "whatsapp_outbox" ("status", "created_at");
