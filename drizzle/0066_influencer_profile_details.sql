-- The ten things her profile screen asks her for, and the columns that were missing.
--
-- Eight of the ten had nowhere to go: birth date, address, marital status, religion, children,
-- nationalities, languages, profession and social-since had no column, so the screen could only ever show
-- them empty. gender and birth year already existed and are untouched.
--
-- Everything is nullable on purpose. A profile is filled in by a person over time, and a column that is
-- required would refuse the first save of somebody who has not got to that field yet. The two arrays default
-- to empty so a read never has to cope with null and an empty list differently.
ALTER TABLE "influencers"
  ADD COLUMN IF NOT EXISTS "birth_date" date,
  ADD COLUMN IF NOT EXISTS "address" text,
  ADD COLUMN IF NOT EXISTS "marital_status" text,
  ADD COLUMN IF NOT EXISTS "religion" text,
  ADD COLUMN IF NOT EXISTS "children_count" integer,
  ADD COLUMN IF NOT EXISTS "nationalities" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "languages" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "profession" text,
  ADD COLUMN IF NOT EXISTS "social_since_year" integer;
