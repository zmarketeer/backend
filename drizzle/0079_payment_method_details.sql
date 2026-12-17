-- Where a transfer came from, for the methods that are not a plain bank transfer.
--
-- A receipt alone cannot be matched to a statement: an InstaPay transfer is found by the address it was sent
-- from, a wallet transfer by the provider and the number. Nullable because a bank transfer needs neither and
-- a balance payment transfers nothing at all; the method on the row says which of the three applies.
--
-- Production's schema does not have to match the journal: 0074 stopped the container by altering a table
-- that was not there. So the table is checked first, and a deploy where it is missing skips these columns
-- with a line in the log instead of dying.
DO $$
BEGIN
  IF to_regclass('public.campaign_payments') IS NULL THEN
    RAISE NOTICE 'campaign_payments is absent, so these columns are not added here';
  ELSE
    ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "instapay_address" text;
    ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "wallet_provider" "wallet_provider";
    ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "wallet_phone" text;
  END IF;
END $$;
