-- What paid for a campaign: a bank transfer the platform received, or the brand's own balance.
--
-- The two are different money paths and the wallet has to know which one a payment used, because a transfer
-- credits the balance before it is spent and a balance payment does not credit anything at all.
CREATE TYPE "public"."payment_funding_source" AS ENUM('TRANSFER', 'BALANCE');--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "funding_source" "public"."payment_funding_source" DEFAULT 'TRANSFER' NOT NULL;--> statement-breakpoint
-- Before any backfill runs: a payment credits the wallet once, and a campaign is paid for once. Enforced by
-- the database so a replayed migration, a retried request or two callers cannot credit the same money twice.
CREATE UNIQUE INDEX IF NOT EXISTS "brand_ledger_transfer_uq" ON "brand_ledger_entries" ("payment_id") WHERE "kind" = 'TRANSFER_IN';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "brand_ledger_spend_uq" ON "brand_ledger_entries" ("campaign_id") WHERE "kind" = 'SPEND';--> statement-breakpoint
-- The backfill: every payment the platform has already approved becomes an opening line in its brand's
-- wallet, and the campaign it paid for becomes the line that spent it. Both, because a transfer alone would
-- show a brand a balance it could spend while the money is already committed to an open campaign.
--
-- Nothing is computed from a campaign's budget or from today's settings: the amount is the payment's own,
-- and the date is its own approval time. Where no approval time was recorded the row says so on the line
-- itself, because a date a brand cannot trust is worse than one it can explain.
INSERT INTO "brand_ledger_entries" ("brand_id", "currency", "kind", "amount", "campaign_id", "payment_id", "reason", "external_ref", "occurred_at")
SELECT c."brand_id", p."currency", 'TRANSFER_IN', p."amount", p."campaign_id", p."id",
       CASE WHEN p."reviewed_at" IS NULL
            THEN 'تحويل بنكي معتمد - رصيد افتتاحي (التاريخ هو تاريخ تقديم الإيصال لأن وقت الاعتماد غير مسجل)'
            ELSE 'تحويل بنكي معتمد - رصيد افتتاحي' END,
       p."reference", coalesce(p."reviewed_at", p."submitted_at")
FROM "campaign_payments" p
JOIN "campaigns" c ON c."id" = p."campaign_id"
WHERE p."status" = 'APPROVED'
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "brand_ledger_entries" ("brand_id", "currency", "kind", "amount", "campaign_id", "payment_id", "reason", "occurred_at")
SELECT c."brand_id", p."currency", 'SPEND', p."amount", p."campaign_id", p."id",
       'دفع حملة من رصيد البراند - رصيد افتتاحي',
       coalesce(p."reviewed_at", p."submitted_at")
FROM "campaign_payments" p
JOIN "campaigns" c ON c."id" = p."campaign_id"
WHERE p."status" = 'APPROVED'
ON CONFLICT DO NOTHING;
