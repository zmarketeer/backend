-- What a campaign asks for, authored once and copied onto the invitations it sends.
--
-- The invitation is the thing she answers, so it keeps its own copy: editing the campaign later must not
-- rewrite what a person was already asked for. Nullable, and null means what every campaign before this
-- meant - one deliverable, named by the coverage itself.
--
-- Production's schema does not have to match the journal: 0074 stopped the container by altering a table
-- that was not there. So the table is checked first, and a deploy where it is missing skips these columns
-- with a line in the log instead of dying.
DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NULL THEN
    RAISE NOTICE 'campaigns is absent, so these columns are not added here';
  ELSE
    ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "deliverables" jsonb;
  END IF;
END $$;
