-- Every message that crosses the WhatsApp line, in both directions.
--
-- Until now the only WhatsApp tables described the link itself: one row saying which number is paired and
-- when it last beat. Nothing wrote down a single message, so a conversation screen over this store would
-- have been a picture of a product that does not exist.
--
-- The line number is on every row rather than read from the session at display time. The session holds the
-- number linked now, and a message's line is a fact about the message: pairing a new SIM must not relabel
-- yesterday's conversations as having happened on it. The provider id is WhatsApp's own, and the unique key
-- is (line, provider id), so the redelivery that follows every reconnect updates nothing.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal, and a
-- migration that assumes a table exists has already taken the platform down once.
DO $$
BEGIN
  IF to_regclass('public.whatsapp_messages') IS NULL THEN
    CREATE TYPE "whatsapp_message_direction" AS ENUM ('INBOUND', 'OUTBOUND');
    CREATE TABLE "whatsapp_messages" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "line_number" text NOT NULL,
      "conversation_jid" text NOT NULL,
      "provider_message_id" text NOT NULL,
      "direction" "whatsapp_message_direction" NOT NULL,
      "sender_jid" text,
      "sender_name" text,
      "body" text DEFAULT '' NOT NULL,
      "media_kind" text,
      "media_mime" text,
      "media_name" text,
      "media_caption" text,
      "sent_at" timestamp with time zone NOT NULL,
      "received_at" timestamp with time zone DEFAULT now() NOT NULL,
      CONSTRAINT "whatsapp_messages_media_ck" CHECK (
        ("media_kind" IS NULL AND "media_mime" IS NULL AND "media_name" IS NULL AND "media_caption" IS NULL)
        OR ("media_kind" IS NOT NULL AND "media_mime" IS NOT NULL)
      )
    );
    CREATE UNIQUE INDEX "whatsapp_messages_provider_uq" ON "whatsapp_messages" ("line_number", "provider_message_id");
    CREATE INDEX "whatsapp_messages_conversation_idx" ON "whatsapp_messages" ("conversation_jid", "sent_at");
  END IF;
END $$;
