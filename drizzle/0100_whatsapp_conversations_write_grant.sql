-- Give conversations.write to the people who already hold conversations.read.
--
-- The permission shipped in 0099 with no holder, which is a feature that is dead on arrival and looks
-- finished: the console draws the reply box, the api refuses the request, and the person who built it is the
-- first to see a 403. A permission without a grant is the same class of mistake as a route without a caller.
--
-- The grant goes to readers rather than to every platform admin on purpose. conversations.read is a grant
-- somebody made deliberately, one person at a time, for reading other people's messages; answering those
-- messages is the same relationship and not a wider one. An admin who was never trusted with the reading is
-- not silently trusted with the writing by this migration.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE NOTICE 'users is absent, so no conversations.write grant is applied here';
    RETURN;
  END IF;

  UPDATE "users"
     SET "permissions" = array_append("permissions", 'conversations.write')
   WHERE 'conversations.read' = ANY("permissions")
     AND NOT ('conversations.write' = ANY("permissions"));
END $$;
