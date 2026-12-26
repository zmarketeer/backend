-- The place a branch sits at, in words: the label the map's card prints and a check-in screen names.
--
-- Coordinates already exist on this table and have writers; what was missing was the name. Additive, so
-- the container still serving during the swap keeps working: it selects the columns it declares and
-- never this one.
DO $$
BEGIN
  IF to_regclass('public.branches') IS NOT NULL THEN
    ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "place_label" text;
  END IF;
END $$;
