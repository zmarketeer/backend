-- The two numbers a gift or voucher receipt was charged on.
--
-- The total was stored and the arithmetic behind it was not: a paid in-kind campaign read back
-- gift_fee_amount null and gift_participants 0, because neither existed on the row and the read only answered
-- them on the provisional quote. Support then could not tell whether the fee had moved or the participant
-- count had. Stored at submit beside the fee rate and the VAT rate, for the same reason those are stored: what
-- a brand was charged must not be recomputed from today's settings.
--
-- Null on rows written before this column existed, and on CASH campaigns where neither applies.
--
-- Guarded like every migration since 0074.

DO $$
BEGIN
  IF to_regclass('public.campaign_payments') IS NULL THEN
    RAISE NOTICE 'campaign_payments is absent, so the gift figures are not added here';
    RETURN;
  END IF;

  ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "gift_fee_amount" integer;
  ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "gift_participants" integer;
END $$;
