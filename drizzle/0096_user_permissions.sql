-- What a person may do beyond their role, as named codes.
--
-- A role answers "who is this"; a permission answers "what may they reach". The WhatsApp conversations are the
-- first thing that needs the difference: the platform's own staff should not all read other people's private
-- conversations just because they are admins.
--
-- The column defaults to an empty array, which is the honest state for an account that has been granted nothing
-- by name. The existing platform admins are backfilled with conversations.read because the console today has
-- exactly one staff account and it must keep working; that backfill is recorded here rather than left to a
-- screen someone has to remember to visit.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.
DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE NOTICE 'users is absent, so the permissions column is not added here';
    RETURN;
  END IF;
  ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "permissions" text[] DEFAULT '{}'::text[] NOT NULL;
  UPDATE "users" SET "permissions" = array_append("permissions", 'conversations.read')
  WHERE "role" = 'PLATFORM_ADMIN' AND NOT ('conversations.read' = ANY("permissions"));
END $$;
