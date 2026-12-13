-- A refund is recorded once per transfer.
--
-- Support makes a bank transfer and records it against the brand's balance. The same transfer reference
-- twice would take the money out twice, so the database refuses it rather than a service check that two
-- admins pressing at the same moment could both pass.
CREATE UNIQUE INDEX IF NOT EXISTS "brand_ledger_refund_uq" ON "brand_ledger_entries" ("brand_id", "external_ref") WHERE "kind" = 'REFUND';
