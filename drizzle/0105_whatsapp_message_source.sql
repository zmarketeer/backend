-- Who put a message on the line: the platform, or the line itself.
--
-- `direction` alone could not say it. OUTBOUND covered two different things - words the console sent through
-- the outbox, and words the owner of the number typed on their own phone - and the console drew both as
-- «إدارة المنصة». That attributed a person's sentence to the platform, which is the one thing a record of who
-- said what must never do.
--
-- The column is NOT NULL with no default, so a writer that forgets it fails at the insert instead of filing a
-- person's words under the platform. The rows that already exist cannot be told apart: a platform send and a
-- phone send both carry only the provider id, so there is nothing in the row that distinguishes them. Those
-- become NOT_RECORDED - a gap that says it is a gap, rather than a guess that reads as history.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.

DO $$
BEGIN
  IF to_regclass('public.whatsapp_messages') IS NULL THEN
    RAISE NOTICE 'whatsapp_messages is absent, so no source column is added here';
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'whatsapp_message_source') THEN
    CREATE TYPE "whatsapp_message_source" AS ENUM ('PLATFORM', 'LINE', 'NOT_RECORDED');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'whatsapp_messages' AND column_name = 'source'
  ) THEN
    ALTER TABLE "whatsapp_messages" ADD COLUMN "source" "whatsapp_message_source";
    UPDATE "whatsapp_messages" SET "source" = 'NOT_RECORDED' WHERE "source" IS NULL;
    ALTER TABLE "whatsapp_messages" ALTER COLUMN "source" SET NOT NULL;
  END IF;
END $$;
