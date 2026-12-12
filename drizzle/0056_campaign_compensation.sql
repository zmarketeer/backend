-- Whether a campaign pays money at all.
--
-- Some campaigns pay influencers in gifts. In those the influencer sets no amount and only accepts
-- joining, so her invitations carry a null offer - null, not zero, because zero is a price and an
-- invitation that offers nothing is a different claim from one that offers no money. The platform's
-- revenue on such a campaign is a fixed fee per participating influencer.
--
-- Kept apart from `payment_model`, which says how a budget is expressed: a gift campaign is still per
-- influencer, so adding GIFT to that enum would conflate two questions. Every campaign that exists is
-- CASH, which is what the default says.
CREATE TYPE "public"."campaign_compensation" AS ENUM('CASH', 'GIFT');
--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "compensation" "campaign_compensation" DEFAULT 'CASH' NOT NULL;
--> statement-breakpoint
-- The gift fee, per country, in that country's currency. No default: a country without one refuses to
-- price a gift campaign instead of making it free.
ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "gift_fee_amount" integer;
--> statement-breakpoint
-- A gift campaign is not priced by the percentage at all, so its payment row has no rate to record. Null
-- says "no percentage applied", which is the truth; zero would claim a rate of nothing.
ALTER TABLE "campaign_payments" ALTER COLUMN "fee_rate_bp" DROP NOT NULL;
