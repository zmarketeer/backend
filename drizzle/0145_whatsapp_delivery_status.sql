-- How far a message got, kept from the provider's own acknowledgements.
--
-- The console drew every outbound message the same way, so a message WhatsApp refused and one that was read
-- looked identical. A brand reading that screen takes it as truth, which makes "sent" the most expensive word
-- on it when it is not true.
--
-- WhatsApp reports the journey in steps - the server took it, the handset took it, somebody opened it - and the
-- library hands those over as numeric acknowledgements naming the message by the id the send returned. That id
-- is already the unique key of this table, so the acknowledgement has a row to land on.
--
-- Added NOT NULL with a default in one statement. The default is a compatibility shim, not a hiding place: two
-- builds serve at once during a swap and the old one inserts into this table without the column, so a bare
-- `SET NOT NULL` would drop inbound messages for the length of the drain. The default fills those writes with
-- NOT_RECORDED - which is also the truthful label for a row written by a build that did not record a status, and
-- not SENT, because nothing in such a row says the message ever left the phone.
--
-- The new build never relies on it: the row type requires `deliveryStatus`, `recordInbound` states RECEIVED and
-- `recordOutbound` states SENT, and `test/whatsapp-message-source-writers.spec.ts` holds that line with a test on
-- the writers rather than on the schema.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.

DO $$
BEGIN
  IF to_regclass('public.whatsapp_messages') IS NULL THEN
    RAISE NOTICE 'whatsapp_messages is absent, so no delivery status column is added here';
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'whatsapp_message_status') THEN
    CREATE TYPE "whatsapp_message_status" AS ENUM (
      'FAILED', 'NOT_RECORDED', 'RECEIVED', 'PENDING', 'SENT', 'DELIVERED', 'READ'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'whatsapp_messages' AND column_name = 'delivery_status'
  ) THEN
    -- One statement, and no `SET NOT NULL` after it: the default fills the existing rows in the same step, so
    -- there is no moment when a writer can see the column and not a value for it.
    ALTER TABLE "whatsapp_messages"
      ADD COLUMN "delivery_status" "whatsapp_message_status" NOT NULL DEFAULT 'NOT_RECORDED';
  END IF;
END $$;
