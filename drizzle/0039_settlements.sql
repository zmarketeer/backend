-- What the platform owes a person, as a row rather than as arithmetic in a screen.
--
-- Until now an agreement existed (offer_net, proposed_net, price_approved_at) and money did not: the brand
-- portal added offers up in the browser, which is a second source of truth for money and drifts from the
-- agreement without anyone noticing. A settlement is the row that says this influencer is owed this amount
-- for this campaign, in this currency, from this agreement.
CREATE TYPE "settlement_status" AS ENUM ('ACCRUED', 'PAYABLE', 'PAID', 'VOID', 'REVERSED');
--> statement-breakpoint
CREATE TYPE "settlement_basis" AS ENUM ('OFFER_ACCEPTED', 'COUNTER_APPROVED');
--> statement-breakpoint
CREATE TABLE "settlements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "campaign_id" uuid NOT NULL REFERENCES "campaigns" ("id") ON DELETE CASCADE,
  "invitation_id" uuid NOT NULL REFERENCES "invitations" ("id") ON DELETE CASCADE,
  "influencer_id" uuid NOT NULL REFERENCES "influencers" ("id") ON DELETE CASCADE,
  "brand_id" uuid NOT NULL REFERENCES "brands" ("id") ON DELETE CASCADE,
  -- Copied from the campaign at accrual. A campaign's currency is the campaign's; a settlement never
  -- converts and is never summed across currencies.
  "currency" varchar(3) NOT NULL,
  -- The agreed net at the moment the agreement completed, snapshotted like a payment's fee rate: a later
  -- edit to the campaign must not rewrite what a person was promised.
  "amount" integer NOT NULL,
  "basis" "settlement_basis" NOT NULL,
  "status" "settlement_status" NOT NULL DEFAULT 'ACCRUED',
  "agreed_at" timestamp with time zone NOT NULL DEFAULT now(),
  "payable_at" timestamp with time zone,
  "paid_at" timestamp with time zone,
  "paid_by_user_id" uuid REFERENCES "users" ("id"),
  "payment_reference" text,
  "voided_at" timestamp with time zone,
  "void_reason" text,
  -- A correction is another row pointing at the one it corrects. A paid row is never edited and never
  -- deleted, so a reversal leaves both the payment and its undo on the record.
  "reversal_of_id" uuid REFERENCES "settlements" ("id"),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- One live settlement per invitation. Reversals are the exception, which is why the index is partial.
CREATE UNIQUE INDEX "settlements_invitation_live_uq" ON "settlements" ("invitation_id") WHERE "reversal_of_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "settlements_campaign_idx" ON "settlements" ("campaign_id");
--> statement-breakpoint
CREATE INDEX "settlements_influencer_idx" ON "settlements" ("influencer_id");
--> statement-breakpoint
CREATE INDEX "settlements_status_idx" ON "settlements" ("status");
