-- A licence is a document, not only a number.
--
-- The number alone cannot be checked by anyone: the issuer says who to check it with, the expiry says whether
-- it is still one, and the document is the thing itself, held as a key into the private store the same way the
-- profile photo is. All three nullable: a profile with no licence carries none of them, and an old row that
-- carried a number keeps it.
--
-- Production's schema does not have to match the journal: 0074 stopped the container by altering a table
-- that was not there. So the table is checked first, and a deploy where it is missing skips these columns
-- with a line in the log instead of dying.
DO $$
BEGIN
  IF to_regclass('public.influencers') IS NULL THEN
    RAISE NOTICE 'influencers is absent, so these columns are not added here';
  ELSE
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_issuer" text;
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_expires_on" date;
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_document_key" text;
  END IF;
END $$;
