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
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "has_rate" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "min_voucher_value" integer;
--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "collaboration_types" "collaboration_type"[] DEFAULT '{}' NOT NULL;
--> statement-breakpoint
-- التراخيص الإعلامية: whether she has a licence, and which of the three categories it is. The status stays the
-- operator's decision; these two are what she declares.
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "has_license" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_category" "license_category";
