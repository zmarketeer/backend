-- Where a transfer came from, for the methods that are not a plain bank transfer.
--
-- A receipt alone cannot be matched to a statement: an InstaPay transfer is found by the address it was sent
-- from, a wallet transfer by the provider and the number. Nullable because a bank transfer needs neither and
-- a balance payment transfers nothing at all; the method on the row says which of the three applies.
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "instapay_address" text;
--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "wallet_provider" "wallet_provider";
--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "wallet_phone" text;
