-- The money at the end of a campaign, and a correction after payment.
--
-- A release row says what goes back to the brand when its campaign closes: the budget that was never
-- committed, plus the fee charged on money that never settled. It is written once, in the transaction
-- that closes the campaign, and stores the arithmetic of that moment so a later edit to the campaign
-- cannot move it.
CREATE TABLE IF NOT EXISTS "campaign_releases" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "campaign_id" uuid NOT NULL REFERENCES "campaigns" ("id") ON DELETE CASCADE,
  "payment_id" uuid NOT NULL REFERENCES "campaign_payments" ("id"),
  "currency" varchar(3) NOT NULL,
  "budget" integer NOT NULL,
  "fee_rate_bp" integer NOT NULL,
  "fee_paid" integer NOT NULL,
  "settled" integer NOT NULL,
  "fee_on_settled" integer NOT NULL,
  "unused_budget" integer NOT NULL,
  "fee_difference" integer NOT NULL,
  "released" integer NOT NULL,
  "accrued_at_close" integer NOT NULL DEFAULT 0,
  "closed_path" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_releases_campaign_uq" ON "campaign_releases" ("campaign_id");
--> statement-breakpoint
-- A paid row is reversed once. The reversal is a new row pointing at the paid one, so two concurrent
-- reversals of the same payment cannot both land.
CREATE UNIQUE INDEX IF NOT EXISTS "settlements_reversal_uq" ON "settlements" ("reversal_of_id") WHERE "reversal_of_id" IS NOT NULL AND "status" <> 'VOID';
