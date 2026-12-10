-- The budget a payment was computed on, stored beside the total it was asked for.
--
-- The fee included in a payment is `amount - budget` by construction. Without the budget the release row
-- would have to invert the rounding from the stored total and the rate to learn what was charged, and
-- money is not a place to reconstruct a number that could have been stored. Nullable because the column
-- arrives after the rows: a payment with no budget says so instead of implying a zero.
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "budget" integer;
