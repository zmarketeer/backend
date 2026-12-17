-- Where an influencer's money goes, saved once instead of typed on every withdrawal request.
--
-- The withdrawal row keeps carrying the destination it was paid to: a request is a record of where money went,
-- not a pointer to a setting that can change afterwards. This table is what she uses next time, so the withdraw
-- screen fills the form instead of asking again.
CREATE TABLE IF NOT EXISTS "influencer_payout_methods" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "influencer_id" uuid NOT NULL REFERENCES "influencers"("id") ON DELETE CASCADE,
  "method" "withdrawal_method" NOT NULL,
  "iban" text,
  "instapay_address" text,
  "wallet_provider" "wallet_provider",
  "wallet_phone" text,
  "label" text,
  "is_default" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  -- One rail per row, the same rule the withdrawal table already enforces: a row that says BANK_TRANSFER and
  -- carries a wallet number is a request nobody can pay.
  CONSTRAINT "influencer_payout_methods_rail_ck" CHECK (
    ("method" = 'BANK_TRANSFER' and "iban" is not null and "instapay_address" is null and "wallet_phone" is null)
    or ("method" = 'INSTAPAY' and "instapay_address" is not null and "iban" is null and "wallet_phone" is null)
    or ("method" = 'WALLET' and "wallet_provider" is not null and "wallet_phone" is not null and "iban" is null and "instapay_address" is null)
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "influencer_payout_methods_influencer_idx" ON "influencer_payout_methods" ("influencer_id");
--> statement-breakpoint
-- One default, enforced by the database rather than by remembering to clear the last one.
CREATE UNIQUE INDEX IF NOT EXISTS "influencer_payout_methods_default_uq" ON "influencer_payout_methods" ("influencer_id") WHERE "is_default";
