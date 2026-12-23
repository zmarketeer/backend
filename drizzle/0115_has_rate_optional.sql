-- Whether she prices at all becomes a three-state answer: null is "not answered", false is "she does not price".
--
-- The column was NOT NULL DEFAULT false, so every profile that had never been asked said the second one. The screen
-- needs to tell the two apart: a switch she has never touched is not a decision she made.
--
-- The default goes with the constraint. A default of false would put the same claim back on the next row inserted
-- without the field, which is the row a person who has not answered produces.
--
-- Existing rows keep their false. In them the two states are indistinguishable - the value came from the default, not
-- from her - so rewriting them to null would be an invented answer in the other direction, and one that would make a
-- woman who deliberately turned pricing off appear never to have been asked. Nothing is backfilled.
--
-- Guarded like every migration since 0074, and numbered 0115 because 0114 is the campaign metric source column.

DO $$
BEGIN
  IF to_regclass('public.influencers') IS NULL THEN
    RAISE NOTICE 'influencers is absent, so has_rate is left alone';
    RETURN;
  END IF;

  ALTER TABLE "influencers" ALTER COLUMN "has_rate" DROP NOT NULL;
  ALTER TABLE "influencers" ALTER COLUMN "has_rate" DROP DEFAULT;
END $$;
