-- One row per participant whose gift or voucher fee has been charged, so a second charge is impossible.
--
-- The fee is charged on the payment (participants x the country's fee plus VAT) and nothing recorded which
-- participant it was charged for. That left one sequence open: a receipt rejected, a late participant paid by
-- a top-up, then the campaign receipt resubmitted - and priceCampaign() recomputed the fee over every
-- completed invitation, including the one the top-up had already charged.
--
-- Keyed on (campaign_id, invitation_id): a participant can be charged once in a campaign, whatever door the
-- money came through. The row is written when the payment that covers her is approved, because that is when
-- the fee becomes final, and it names that payment so the money can be traced back from the participant.
--
-- Guarded like every migration since 0074.

DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NULL OR to_regclass('public.invitations') IS NULL THEN
    RAISE NOTICE 'campaigns or invitations is absent, so campaign_gift_fee_accruals is not created here';
    RETURN;
  END IF;

  CREATE TABLE IF NOT EXISTS "campaign_gift_fee_accruals" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "campaign_id" uuid NOT NULL REFERENCES "campaigns"("id") ON DELETE CASCADE,
    "invitation_id" uuid NOT NULL REFERENCES "invitations"("id") ON DELETE CASCADE,
    "payment_id" uuid REFERENCES "campaign_payments"("id") ON DELETE SET NULL,
    "amount" integer NOT NULL,
    "currency" varchar(3) NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  );

  CREATE UNIQUE INDEX IF NOT EXISTS "campaign_gift_fee_accruals_participant_uq"
    ON "campaign_gift_fee_accruals" ("campaign_id", "invitation_id");
  CREATE INDEX IF NOT EXISTS "campaign_gift_fee_accruals_campaign_idx"
    ON "campaign_gift_fee_accruals" ("campaign_id");
END $$;
