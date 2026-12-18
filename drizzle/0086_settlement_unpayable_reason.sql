-- Why a settlement stopped being payable, in words rather than a code.
--
-- A coverage rejection after a row was already payable has to leave the ledger readable: the row goes back to
-- accrued, and this says why, so the person owed the money knows what to do instead of watching a number
-- disappear. Null means nothing took it away.
--
-- Production's schema does not have to match the journal: 0074 stopped the container by altering a table
-- that was not there. So the table is checked first, and a deploy where it is missing skips this column
-- with a line in the log instead of dying.
DO $$
BEGIN
  IF to_regclass('public.settlements') IS NULL THEN
    RAISE NOTICE 'settlements is absent, so this column is not added here';
  ELSE
    ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "unpayable_reason" text;
  END IF;
END $$;
