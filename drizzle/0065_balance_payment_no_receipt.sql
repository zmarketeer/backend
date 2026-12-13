-- A campaign paid for out of the brand's balance has no receipt, because nothing was transferred.
--
-- The column was required while a bank transfer was the only way to pay. A balance payment carries no key at
-- all rather than a made-up one, and the row says which door the money came through in funding_source.
ALTER TABLE "campaign_payments" ALTER COLUMN "receipt_key" DROP NOT NULL;
