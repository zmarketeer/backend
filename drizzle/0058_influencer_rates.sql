-- What an influencer asks for her work, per post type, per currency.
--
-- Her price is hers: it is set in her profile and a campaign reads it, so nothing here is compared
-- against a brand's budget at accrual. The currency column exists so that one row shape serves both
-- answers to the open question: if she prices in a single currency, there is one row per type and the
-- screen shows one number; if she prices per currency, a campaign reads the row in its own currency.
-- No conversion is ever done between them, and no total is ever summed across currencies.
CREATE TABLE IF NOT EXISTS "influencer_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"influencer_id" uuid NOT NULL,
	"type" "campaign_type_key" NOT NULL,
	"currency" varchar(3) NOT NULL,
	"amount_net" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "influencer_rates" ADD CONSTRAINT "influencer_rates_influencer_id_influencers_id_fk" FOREIGN KEY ("influencer_id") REFERENCES "influencers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "influencer_rates_uq" ON "influencer_rates" USING btree ("influencer_id","type","currency");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "influencer_rates_influencer_idx" ON "influencer_rates" USING btree ("influencer_id");
