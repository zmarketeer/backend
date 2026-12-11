-- The influencer wallet, and the one place a payment can be partial.
--
-- The ledger stays the only writer of what is owed and what has been sent. A withdrawal is a request
-- to send a sum, and the sum does not have to match a settlement row: she can ask for 500 out of 5000.
-- So a row carries how much of it has been paid, PAID means the row is paid in full, and a row paid in
-- part stays PAYABLE with the remainder owed. The alternative was a second balance somewhere in the
-- wallet, which is exactly the number the ledger and the screen would eventually disagree about.
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "paid_amount" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
-- Every row paid before this column existed was paid in full: PAID was the only state money left in.
UPDATE "settlements" SET "paid_amount" = "amount" WHERE "status" = 'PAID' AND "paid_amount" = 0;
--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_paid_amount_within_amount" CHECK ("paid_amount" >= 0 AND "paid_amount" <= "amount");
--> statement-breakpoint
-- A row that says PAID says it was paid in full. Without this, a writer could leave a PAID row with
-- nothing recorded against it and the totals would quietly under-report money that went out.
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_paid_means_paid_in_full" CHECK ("status" <> 'PAID' OR "paid_amount" = "amount");
--> statement-breakpoint
-- How she wants the money sent, and where. The three rails Ahmed named at 01:23 on 11 December: a bank
-- transfer, an InstaPay address, or a wallet (the mobile wallets and the bank's own).
CREATE TYPE "withdrawal_method" AS ENUM ('BANK_TRANSFER', 'INSTAPAY', 'WALLET');
--> statement-breakpoint
CREATE TYPE "wallet_provider" AS ENUM ('VODAFONE_CASH', 'ORANGE_CASH', 'WE_PAY', 'ETISALAT_CASH', 'BANK_WALLET');
--> statement-breakpoint
-- REQUESTED reserves the amount while an admin decides. APPROVED means the transfer went out and the
-- ledger rows behind it were paid. REJECTED and FAILED both give the reservation back: the first is a
-- decision not to send, the second a transfer that was attempted and did not complete.
CREATE TYPE "withdrawal_status" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'FAILED');
--> statement-breakpoint
CREATE TABLE "withdrawals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "influencer_id" uuid NOT NULL REFERENCES "influencers" ("id") ON DELETE CASCADE,
  -- The currency of the settlement rows this request draws on. A wallet never converts, so a request
  -- is in one currency and pays rows in that currency only.
  "currency" varchar(3) NOT NULL,
  "amount" integer NOT NULL,
  "method" "withdrawal_method" NOT NULL,
  -- The destination is entered with the request and shown to the admin before any transfer, because the
  -- admin is the one who types it into a bank. Exactly one rail's fields are filled.
  "iban" text,
  "instapay_address" text,
  "wallet_provider" "wallet_provider",
  "wallet_phone" text,
  "status" "withdrawal_status" NOT NULL DEFAULT 'REQUESTED',
  "requested_at" timestamp with time zone NOT NULL DEFAULT now(),
  "decided_at" timestamp with time zone,
  "decided_by_user_id" uuid REFERENCES "users" ("id"),
  -- The bank's or the wallet's own reference for the transfer that was made.
  "transfer_reference" text,
  -- Why it was refused, or why the transfer did not go through. A person reads this.
  "decision_reason" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "withdrawals_amount_positive" CHECK ("amount" > 0),
  CONSTRAINT "withdrawals_destination_matches_method" CHECK (
    ("method" = 'BANK_TRANSFER' AND "iban" IS NOT NULL AND "instapay_address" IS NULL AND "wallet_provider" IS NULL AND "wallet_phone" IS NULL)
    OR ("method" = 'INSTAPAY' AND "instapay_address" IS NOT NULL AND "iban" IS NULL AND "wallet_provider" IS NULL AND "wallet_phone" IS NULL)
    OR ("method" = 'WALLET' AND "wallet_provider" IS NOT NULL AND "wallet_phone" IS NOT NULL AND "iban" IS NULL AND "instapay_address" IS NULL)
  )
);
--> statement-breakpoint
CREATE INDEX "withdrawals_influencer_idx" ON "withdrawals" ("influencer_id");
--> statement-breakpoint
CREATE INDEX "withdrawals_status_idx" ON "withdrawals" ("status");
