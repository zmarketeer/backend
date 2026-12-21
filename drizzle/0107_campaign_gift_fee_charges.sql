-- One row per participant a gift campaign's fee is charged for, written when that participant settles.
--
-- The fee is a fixed amount per participating influencer. Until now it existed only as arithmetic: the campaign
-- payment multiplied a count by the country's fee, the late-addition top-up multiplied its own rows by it, and
-- nothing anywhere recorded which participant had been charged. So two computations over the same person could
-- not be refused, only argued about, and a receipt could not be audited against the people it covered.
--
-- The row is the ledger. It is written when the participant settles - she accepts, she is a no-show, or her
-- invitation expires, which is the set Ahmed named as the moment the campaign's value is computed - and the
-- unique index on invitation_id is the whole double-charge guard: a second attempt fails at the insert rather
-- than being trusted to arithmetic upstream.
--
-- The row records how the participant settled and does not decide whether that settlement is billable: Ahmed's
-- instruction is that the fee is per participating influencer, and whether a no-show or an expired invitation
-- counts as participation is a question he has not answered. A row that guessed would be a wrong invoice; a row
-- that records the outcome lets the answer be applied later without rewriting history.
--
-- The amount and the VAT are stored, not recomputed: a country's gift fee can change, and a charge already
-- written must keep the figure it was written with.
--
-- Guarded like every migration since 0074, and numbered 0107 because 0105 is held by a pushed branch
-- (feat/whatsapp-message-source) and 0106 by this one.

DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NULL OR to_regclass('public.invitations') IS NULL THEN
    RAISE NOTICE 'campaigns or invitations is absent, so the gift fee ledger is not created here';
    RETURN;
  END IF;

  CREATE TABLE IF NOT EXISTS "campaign_gift_fee_charges" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "campaign_id" uuid NOT NULL REFERENCES "campaigns"("id") ON DELETE CASCADE,
    "invitation_id" uuid NOT NULL REFERENCES "invitations"("id") ON DELETE CASCADE,
    "currency" varchar(3) NOT NULL,
    -- How the participant settled: she accepted, she was a no-show, or her invitation expired. This is the
    -- fact, not a policy: which of the three is billable is a decision nobody has made yet, so the row records
    -- what happened and nothing decides for it.
    "outcome" text NOT NULL,
    "amount" integer NOT NULL,
    "vat_amount" integer,
    "charged_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "campaign_gift_fee_charges_outcome_ck" CHECK ("outcome" in ('ACCEPTED', 'NO_SHOW', 'EXPIRED'))
  );

  CREATE UNIQUE INDEX IF NOT EXISTS "campaign_gift_fee_charges_invitation_uq" ON "campaign_gift_fee_charges" ("invitation_id");
  CREATE INDEX IF NOT EXISTS "campaign_gift_fee_charges_campaign_idx" ON "campaign_gift_fee_charges" ("campaign_id");
END $$;
