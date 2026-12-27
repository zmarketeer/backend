-- The six fields the console's add-country screen draws and the create route could not take.
--
-- The screen (zmarketeer/admin#238, frame admin_19) asks for a dialling prefix, a default timezone, a scraping
-- priority, one of three activation states, operational notes and the country's platform set. The route took
-- none of them, so the console named them on the page instead of drawing a control that opens onto nothing.
--
-- Additive and safe to re-run: two enum types, five nullable columns, one backfill.
--
-- `launch_state` replaces a boolean the console could only draw two ways. The boolean stays and is what every
-- existing reader gates on (a country whose campaigns are off must not start appearing because a new column
-- arrived), so the backfill keeps today's meaning exactly: enabled countries are ACTIVE, the rest are DRAFT.
-- PILOT is the third state the frame draws and nothing is in it until a person puts a country there.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'country_scraping_priority') THEN
    CREATE TYPE "country_scraping_priority" AS ENUM ('HIGH', 'MEDIUM', 'LOW');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'country_launch_state') THEN
    CREATE TYPE "country_launch_state" AS ENUM ('ACTIVE', 'PILOT', 'DRAFT');
  END IF;
END $$;--> statement-breakpoint

ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "dial_code" varchar(5);--> statement-breakpoint
ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "timezone" text;--> statement-breakpoint
ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "scraping_priority" "country_scraping_priority" DEFAULT 'MEDIUM' NOT NULL;--> statement-breakpoint
ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "launch_state" "country_launch_state" DEFAULT 'DRAFT' NOT NULL;--> statement-breakpoint
ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "operational_notes" text;--> statement-breakpoint

-- Today's meaning, preserved: a country whose campaigns are on is a live market.
UPDATE "countries" SET "launch_state" = 'ACTIVE' WHERE "campaigns_enabled" = true;--> statement-breakpoint

-- The dialling prefix is stored with its plus and nothing else, so a number built from it cannot end up with a
-- doubled or missing sign. A prefix is at most four digits (the longest assigned today is four).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'countries_dial_code_shape') THEN
    ALTER TABLE "countries" ADD CONSTRAINT "countries_dial_code_shape"
      CHECK ("dial_code" IS NULL OR "dial_code" ~ '^\+[0-9]{1,4}$');
  END IF;
END $$;
