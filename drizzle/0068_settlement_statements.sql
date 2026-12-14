-- A settlement statement, frozen at the moment the campaign closes.
--
-- Her statement was a view of the settlement ledger, read fresh every time. That is right while a campaign is
-- open, and wrong the moment it closes: a brand files the document, and a later void, reversal or correction
-- would silently rewrite a page that has already been filed. So a close writes the figures as they stood.
--
-- Every money column is stored in the row's own currency and nothing converts, so a statement across two
-- currencies is two totals rather than one number with an invented rate behind it.

CREATE TABLE IF NOT EXISTS "settlement_statements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "settlement_id" uuid NOT NULL REFERENCES "settlements"("id") ON DELETE CASCADE,
  "campaign_id" uuid NOT NULL REFERENCES "campaigns"("id") ON DELETE CASCADE,
  "influencer_id" uuid NOT NULL REFERENCES "influencers"("id") ON DELETE CASCADE,
  "brand_id" uuid NOT NULL REFERENCES "brands"("id") ON DELETE CASCADE,
  -- The number she was shown while the campaign was open, frozen with the rest: a document whose number changes
  -- is not a document.
  "invoice_number" text NOT NULL,
  "issued_at" timestamptz NOT NULL,
  "currency" varchar(3) NOT NULL,
  "amount" integer NOT NULL,
  "tax_country_code" varchar(2),
  -- Null when no rate was set, which is not a rate of zero: the statement says the rate is not set.
  "tax_rate_bp" integer,
  -- Computed and stored, because a rate with no tax beside it is a number nobody can use.
  "tax_amount" integer,
  "gross" integer,
  "status_at_close" text NOT NULL,
  "frozen_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("settlement_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "settlement_statements_campaign_idx" ON "settlement_statements" ("campaign_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "settlement_statements_influencer_idx" ON "settlement_statements" ("influencer_id");
