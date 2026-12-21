-- The gift fee's two figures, kept on the receipt beside the total they made.
--
-- A gift campaign is charged a fixed amount per participating influencer, and the receipt stores the fee and the
-- VAT that made up the amount - but not the two numbers that explain it: the per-head amount and the count it was
-- multiplied by. So a brand reading a past gift receipt gets 57,000 with no way to see that it is two participants
-- at 25,000 plus 14% VAT, and the summary read reports null and zero for both figures exactly when a receipt
-- exists, which is the moment the brand most needs them.
--
-- Stored rather than derived, for the same reason the fee and the VAT are: the country's gift fee can change after
-- the receipt, and a receipt that recomputes its own basis states a number the brand was never charged.
--
-- Null on a cash campaign, where the fee is a percentage of the influencer cost and there is no per-head figure.
--
-- Guarded like every migration since 0074, and numbered 0106 rather than 0105 because a pushed branch already
-- holds 0105 (feat/whatsapp-message-source): the number is checked against the branches, not only against main.

DO $$
BEGIN
  IF to_regclass('public.campaign_payments') IS NULL THEN
    RAISE NOTICE 'campaign_payments is absent, so the gift basis is not added here';
    RETURN;
  END IF;

  ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "gift_fee_amount" integer;
  ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "gift_participants" integer;
END $$;
