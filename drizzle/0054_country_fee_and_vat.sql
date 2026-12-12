-- The platform's fee and VAT, per country.
--
-- Both are money a campaign is priced with, and both differ by country: a country can carry its own fee
-- rate and its own VAT rate, and VAT can be switched off for a country that has none. The global
-- `billing.feeRateBp` stays as the fallback for a country with no rate of its own, so a campaign is never
-- priced at zero by accident.
--
-- `countries.tax_rate_bp` already existed and keeps its meaning: the VAT rate. `vat_enabled` is the
-- switch beside it, because a country with a rate and VAT off is a real state.
ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "fee_rate_bp" integer;
--> statement-breakpoint
ALTER TABLE "countries" ADD COLUMN IF NOT EXISTS "vat_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- The resolved VAT rate travels on the payment row beside the fee rate, so a later change to a country's
-- rate cannot rewrite what a brand was already charged.
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "vat_rate_bp" integer;
