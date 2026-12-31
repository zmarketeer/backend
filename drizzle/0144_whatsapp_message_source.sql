-- Who put a message on the line: the platform, or the line itself.
--
-- `direction` alone could not say it. OUTBOUND covered two different things - words the console sent through
-- the outbox, and words the owner of the number typed on their own phone - and the console drew both as
-- «إدارة المنصة». That attributed a person's sentence to the platform, which is the one thing a record of who
-- said what must never do.
--
-- The column arrives NOT NULL with a default, and the default is a compatibility shim rather than a hiding
-- place. Two builds serve at once during a swap, and the old one inserts into this table without the column: a
-- plain `SET NOT NULL` would turn that window into a minute of dropped inbound messages on the exact table this
-- feature exists to make trustworthy. The default fills the old build's writes with NOT_RECORDED, which is also
-- the truthful label for a row written by a build that did not record a source.
--
-- The new build never relies on it: the row type requires `source`, and both writers name it - `recordInbound`
-- passes LINE and `recordOutbound` passes PLATFORM - so a caller that forgets it fails to compile rather than
-- writing NOT_RECORDED. A test on the writers themselves holds that line, because a test that passes because the
-- column has a default would test the schema and not the writer.
--
-- The rows that already exist cannot be told apart: a platform send and a phone send both carry only the
-- provider id, so there is nothing in the row that distinguishes them. Those become NOT_RECORDED - a gap that
-- says it is a gap, rather than a guess that reads as history.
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
    -- One statement, and no `SET NOT NULL` after it: adding the column with its default fills the existing rows
    -- in the same step, so there is no moment when a writer can see the column and not a value for it.
    ALTER TABLE "whatsapp_messages"
      ADD COLUMN "source" "whatsapp_message_source" NOT NULL DEFAULT 'NOT_RECORDED';
  END IF;
END $$;
