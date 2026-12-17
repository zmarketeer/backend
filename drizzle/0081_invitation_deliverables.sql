-- What an invitation asks her for, as a list rather than one piece of work per submission.
--
-- A campaign can ask for a Reel, a Post, three Stories and a Maps rating, and until now the invitation had no
-- way to say so: the coverage carried a key and that was the whole vocabulary. Nullable because every
-- invitation written before this has no list, and null means exactly what those rows already did - one
-- deliverable, named by the coverage itself.
--
-- Production's schema does not have to match the journal: 0074 stopped the container by altering a table
-- that was not there. So the table is checked first, and a deploy where it is missing skips these columns
-- with a line in the log instead of dying.
DO $$
BEGIN
  IF to_regclass('public.invitations') IS NULL THEN
    RAISE NOTICE 'invitations is absent, so these columns are not added here';
  ELSE
    ALTER TABLE "invitations" ADD COLUMN IF NOT EXISTS "deliverables" jsonb;
  END IF;
END $$;
