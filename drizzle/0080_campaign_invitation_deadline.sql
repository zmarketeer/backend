-- The last day an invitation to this campaign can be accepted.
--
-- Nullable on purpose: every campaign written before the field existed has no deadline, and backfilling one
-- would expire invitations nobody was ever told about. When it is set, acceptance is refused from the day
-- after it, computed from this date and the clock rather than written by a background job.
--
-- Production's schema does not have to match the journal: 0074 stopped the container by altering a table
-- that was not there. So the table is checked first, and a deploy where it is missing skips these columns
-- with a line in the log instead of dying.
DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NULL THEN
    RAISE NOTICE 'campaigns is absent, so these columns are not added here';
  ELSE
    ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "invitation_deadline" date;
  END IF;
END $$;
