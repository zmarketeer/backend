-- The two new enums the columns below use, created before them.
DO $$ BEGIN
  CREATE TYPE "collaboration_type" AS ENUM ('PAID_CAMPAIGNS', 'FIELD_VISITS', 'PRODUCT_SHIPPING', 'VOUCHERS');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "license_category" AS ENUM ('TRUSTED_INDIVIDUAL_A', 'ADVERTISING_COMPANY', 'INDEPENDENT_CONTENT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
-- The fields the profile screen draws that the model could not hold.
--
-- ظهور الحساب والتسعير: a switch for whether she sets a rate at all (a profile with no rate is not a profile
-- with a rate of zero), a floor for voucher value, and the kinds of cooperation she prefers - codes rather
-- than free text, so a campaign can be matched against them later.
--
-- Production's schema does not have to match the journal: 0074 stopped the container by altering a table
-- that was not there. So the table is checked first, and a deploy where it is missing skips these columns
-- with a line in the log instead of dying.
DO $$
BEGIN
  IF to_regclass('public.influencers') IS NULL THEN
    RAISE NOTICE 'influencers is absent, so these columns are not added here';
  ELSE
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "has_rate" boolean DEFAULT false NOT NULL;
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "min_voucher_value" integer;
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "collaboration_types" "collaboration_type"[] DEFAULT '{}' NOT NULL;
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "has_license" boolean DEFAULT false NOT NULL;
    ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_category" "license_category";
  END IF;
END $$;
