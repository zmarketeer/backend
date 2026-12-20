-- What a withdrawal rail charges to move money out, per method and per currency.
--
-- Withdrawals are free today, but the platform has to be able to say what a rail costs without a deploy, and the
-- charge differs by method: an InstaPay transfer, a bank transfer and a wallet payout do not cost the same.
--
-- Why an amount and not a rate. The platform's other fee - campaignPayments.fee_rate_bp - is a commission: a share
-- of a transaction, which is why it is a rate. A rail charge is a different kind of money. InstaPay or a bank charges
-- a flat amount to move funds, and it does not get smaller because the withdrawal was smaller. Expressing it as a
-- rate would mean the platform loses money on small withdrawals or overcharges large ones, and either way the number
-- on the screen stops matching the number on the bank statement. Two kinds of fee, deliberately shaped differently.
-- If a rail ever does charge a percentage, that is a different column and a different decision - not this one made
-- polymorphic for a case that does not exist.
--
-- Why (method, currency) and not just method. A wallet is read per currency: the balance is the sum of settlements,
-- and a settlement carries the currency of the campaign that produced it. A charge of 10 is not 10 in another
-- currency, so the pair is the key. A pair with no row is not free - the API answers no fee and a withdrawal refuses
-- by name, because a price nobody configured is not a price of zero.
--
-- Why updated_by_user_id. A fee is a price a person sees. A price nobody can say who changed is the number that ends
-- up in a screenshot with no answer.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.

DO $$
BEGIN
  IF to_regclass('public.withdrawal_method_fees') IS NULL THEN
    CREATE TABLE "withdrawal_method_fees" (
      "method" "withdrawal_method" NOT NULL,
      "currency" varchar(3) NOT NULL,
      "fee_amount" integer DEFAULT 0 NOT NULL,
      "updated_by_user_id" uuid REFERENCES "users"("id"),
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
      CONSTRAINT "withdrawal_method_fees_pkey" PRIMARY KEY ("method", "currency"),
      CONSTRAINT "withdrawal_method_fees_amount_ck" CHECK ("fee_amount" >= 0)
    );
  END IF;
END $$;
--> statement-breakpoint
-- Every rail in every currency the platform already pays in starts at zero, so "free today" is a stored fact rather
-- than an assumption, and the API can answer a number instead of nothing.
INSERT INTO "withdrawal_method_fees" ("method", "currency", "fee_amount")
SELECT m.method, c.currency, 0
FROM (VALUES ('BANK_TRANSFER'::"withdrawal_method"), ('INSTAPAY'::"withdrawal_method"), ('WALLET'::"withdrawal_method")) AS m(method)
CROSS JOIN (SELECT DISTINCT "currency" FROM "countries" WHERE "campaigns_enabled") AS c
ON CONFLICT ("method", "currency") DO NOTHING;
--> statement-breakpoint
-- The fee a withdrawal was actually charged, written when it was requested. The fee table says what a rail costs
-- now; this column says what this person was charged, which is the question a statement has to answer years later.
DO $$
BEGIN
  IF to_regclass('public.withdrawals') IS NOT NULL THEN
    ALTER TABLE "withdrawals" ADD COLUMN IF NOT EXISTS "fee_amount" integer DEFAULT 0 NOT NULL;
  END IF;
END $$;
