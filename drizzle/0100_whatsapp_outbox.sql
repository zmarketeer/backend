-- A message the console asked the platform to send, and what became of it.
--
-- The api does not own the WhatsApp socket - the worker does, one socket per deployment behind an advisory
-- lock - so a route cannot call sendMessage itself. Pairing and unlinking already answer that with a request
-- written on a row the worker polls; a send needs the same seam plus a result, because a person is waiting to
-- hear whether their words left the platform.
--
-- Two columns carry the weight:
--
--   * idempotency_key is NOT NULL and unique per line. A double click, a retried request whose answer was lost
--     and a console that resends after a reconnect all look identical from here, and without the key they are
--     three messages to a real person. The second one answers with the first one's row.
--   * status has SENDING, not just PENDING and SENT. The claim is an update, so two pollers cannot both take
--     the same row; a row left in SENDING is a worker that died between the claim and the answer, which is the
--     one state where the message may or may not have reached WhatsApp. The poll marks those failed with
--     SEND_UNCONFIRMED rather than retrying them, because a retry could double-send and a row that says sent
--     would be a claim the platform cannot support.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal, and a
-- migration that assumes a table exists has already taken the platform down once.

DO $$
BEGIN
  IF to_regclass('public.whatsapp_outbox') IS NULL THEN
    CREATE TYPE "whatsapp_outbox_status" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED');
    CREATE TABLE "whatsapp_outbox" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "line_number" text NOT NULL,
      "conversation_jid" text NOT NULL,
      "body" text NOT NULL,
      "idempotency_key" text NOT NULL,
      "status" "whatsapp_outbox_status" DEFAULT 'PENDING' NOT NULL,
      "provider_message_id" text,
      "error" text,
      "attempts" integer DEFAULT 0 NOT NULL,
      "requested_at" timestamp with time zone DEFAULT now() NOT NULL,
      "sent_at" timestamp with time zone
    );
    CREATE UNIQUE INDEX "whatsapp_outbox_idempotency_uq" ON "whatsapp_outbox" ("line_number", "idempotency_key");
    CREATE INDEX "whatsapp_outbox_pending_idx" ON "whatsapp_outbox" ("line_number", "status", "requested_at");
  END IF;
END $$;
