-- What the campaign asks for in writing: the instructions, the hashtags and the mentions.
--
-- Authored once on the campaign and read through the invitation, never copied onto it. The deliverables one
-- field over are copied on purpose, because they are what she agreed to; a brief that is copied is a brief
-- with two versions the first time a brand fixes a typo.
--
-- Guarded on the table: production's schema does not have to match the journal, and 0074 is the migration
-- that stopped the container for assuming it did.
DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NULL THEN
    RETURN;
  END IF;
  ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "content_instructions" text;
  -- Lists rather than free text: they get counted, copied and checked, and a string that has to be parsed to
  -- be counted is a string two places will parse differently. Stored without the # and @ so comparing is one
  -- operation and the sigil is a rendering choice.
  ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "hashtags" text[] NOT NULL DEFAULT '{}';
  ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "mentions" text[] NOT NULL DEFAULT '{}';
END $$;
