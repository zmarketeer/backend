-- What a campaign costs, as the three figures it is made of.
--
-- The money is no longer a budget someone typed before anyone answered: it is the agreed price of every
-- invitation that reached an agreement, plus the platform's service fee on that cost, plus VAT. The row
-- stores all three so the brand and the admin read the same breakdown, and so a later change to the fee
-- rate cannot rewrite what a brand was already charged.
--
-- `amount` stays the total that was transferred, and `budget` stays the brief's own figure for the rows
-- written before this column existed. VAT is nullable on purpose: until the platform settles what VAT is,
-- a row says it was not applied rather than carrying a zero that reads like a rate of nothing.
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "influencer_cost" integer;
--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "service_fee" integer;
--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "vat_amount" integer;
