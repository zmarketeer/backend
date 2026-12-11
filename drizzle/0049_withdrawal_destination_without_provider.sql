-- The provider list left the influencer's withdraw screen, so a request carries the wallet number alone.
-- The check still refuses a request with no destination: WALLET keeps requiring the phone, and the
-- provider becomes free rather than required, so old rows keep the value they were stored with.
-- One ALTER TABLE with both actions, so the table is never between two rules: it is guarded by the old
-- constraint until the swap commits. The table is empty, so there is nothing to backfill.
ALTER TABLE "withdrawals"
	DROP CONSTRAINT "withdrawals_destination_matches_method",
	ADD CONSTRAINT "withdrawals_destination_matches_method" CHECK (
		("method" = 'BANK_TRANSFER' AND "iban" IS NOT NULL AND "instapay_address" IS NULL AND "wallet_provider" IS NULL AND "wallet_phone" IS NULL)
		OR ("method" = 'INSTAPAY' AND "instapay_address" IS NOT NULL AND "iban" IS NULL AND "wallet_provider" IS NULL AND "wallet_phone" IS NULL)
		OR ("method" = 'WALLET' AND "wallet_phone" IS NOT NULL AND "iban" IS NULL AND "instapay_address" IS NULL)
	);
