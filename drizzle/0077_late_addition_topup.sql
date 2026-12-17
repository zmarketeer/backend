-- Adding an influencer after a campaign's cost is fixed, or while it runs (board card #329).
--
-- Three columns, each guarded: the journal is not evidence about the database (see 0076), so a column is
-- added only when its table exists and only when it is not already there. Nothing here changes a row:
--   invitations.late_addition    false for every row that exists today, which is the truth about them.
--   invitations.topup_payment_id the top-up that covers a late row while one awaits review; null otherwise.
--   campaign_payments.kind       CAMPAIGN for every payment that exists today (one per campaign, the one that
--                                starts it); TOPUP is only ever written by the new flow.
DO $$
BEGIN
  IF to_regclass('public.invitations') IS NOT NULL THEN
    ALTER TABLE "invitations" ADD COLUMN IF NOT EXISTS "late_addition" boolean DEFAULT false NOT NULL;
    ALTER TABLE "invitations" ADD COLUMN IF NOT EXISTS "topup_payment_id" uuid;
  END IF;

  IF to_regclass('public.campaign_payments') IS NOT NULL THEN
    ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "kind" varchar(10) DEFAULT 'CAMPAIGN' NOT NULL;
  END IF;
END $$;
