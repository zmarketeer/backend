-- Where a brand's money landed, not only that it moved.
--
-- A transfer was the only method, so TRANSFER carried the whole story. The console now offers a bank
-- transfer, an InstaPay transfer and a transfer into a digital wallet, and an admin checking a receipt
-- needs to know which of the three to look for. Added to the existing type rather than replacing it: every
-- row already written says TRANSFER and stays true, and BALANCE keeps meaning the platform wallet paid
-- without a receipt.
ALTER TYPE "payment_funding_source" ADD VALUE IF NOT EXISTS 'INSTAPAY';
--> statement-breakpoint
ALTER TYPE "payment_funding_source" ADD VALUE IF NOT EXISTS 'DIGITAL_WALLET';
