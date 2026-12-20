-- The index the conversations list actually asks for, which is scoped by line first.
--
-- Every read of whatsapp_messages starts with the line: the list is `where line_number = $1`, and so is a
-- thread, because a re-paired number must not inherit the previous line's conversations. The table's only
-- index today is (conversation_jid, sent_at), which is the right shape for "this conversation, newest first"
-- and the wrong shape for a query that begins at line_number: a jid is unique across the whole table, so an
-- index that leads with it cannot narrow anything by line. Postgres reads every row and sorts, which is
-- invisible at today's row count and becomes a page that crawls the day a second line exists.
--
-- (line_number, conversation_jid, sent_at) serves both reads: the list narrows by line and gets its grouping
-- and ordering for free, and a thread adds the jid and reads its slice in order. It supersedes nothing - the
-- existing index is still the one a read that does not name a line would use, and dropping an index is a
-- decision for whoever measures, not for the change that adds one.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.

DO $$
BEGIN
  IF to_regclass('public.whatsapp_messages') IS NULL THEN
    RAISE NOTICE 'whatsapp_messages is absent, so no line index is created here';
    RETURN;
  END IF;

  CREATE INDEX IF NOT EXISTS "whatsapp_messages_line_conversation_idx"
    ON "whatsapp_messages" ("line_number", "conversation_jid", "sent_at");
END $$;
