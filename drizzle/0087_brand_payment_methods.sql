-- Where a brand pays from, saved once instead of typed into every receipt.
--
-- The brand-side twin of influencer_payout_methods: one rail per row, the destination that rail needs, one
-- default per brand. The words are the payment's own (TRANSFER / INSTAPAY / DIGITAL_WALLET), not the influencer
-- store's, so a saved method and the receipt it fills cannot drift apart. No card is stored here and none can
-- be: there is no number, expiry or CVV column.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'brand_payment_method') THEN
    CREATE TYPE "brand_payment_method" AS ENUM ('TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET');
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "brand_payment_methods" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "brand_id" uuid NOT NULL REFERENCES "brands"("id") ON DELETE CASCADE,
  "method" "brand_payment_method" NOT NULL,
  "iban" text,
  "instapay_address" text,
  "wallet_provider" "wallet_provider",
  "wallet_phone" text,
  "label" text,
  "is_default" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  -- One rail per row: a row that says TRANSFER and carries a wallet number is a destination nobody can pay.
  CONSTRAINT "brand_payment_methods_rail_ck" CHECK (
    ("method" = 'TRANSFER' and "iban" is not null and "instapay_address" is null and "wallet_phone" is null)
    or ("method" = 'INSTAPAY' and "instapay_address" is not null and "iban" is null and "wallet_phone" is null)
    or ("method" = 'DIGITAL_WALLET' and "wallet_provider" is not null and "wallet_phone" is not null and "iban" is null and "instapay_address" is null)
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "brand_payment_methods_brand_idx" ON "brand_payment_methods" ("brand_id");
--> statement-breakpoint
-- One default, enforced by the database rather than by remembering to clear the last one.
CREATE UNIQUE INDEX IF NOT EXISTS "brand_payment_methods_default_uq" ON "brand_payment_methods" ("brand_id") WHERE "is_default";
