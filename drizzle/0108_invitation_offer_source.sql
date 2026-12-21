-- Where an invitation's amount came from, recorded at insert rather than inferred at read.
--
-- An invitation carries `offer_net` and nothing that says how that number was produced: the brand typed it, it is
-- her posted rate for the post type, it is her profile's per-campaign rate, or it is the campaign's own amount
-- used only because she has no rate at all. The brand's portal has to show the basis - that the number is her
-- price rather than something the brand typed - and it correctly refused to infer it by comparing her rate to the
-- offer, because that comparison reads her rate **today** against an offer written weeks ago. The day she edits
-- her rate, every old invitation would silently change the basis it states. A document that rewrites its own
-- history is worse than a document with a gap in it.
--
-- THE FIELD IS THE OFFER'S ORIGIN, NOT THE AGREEMENT'S. After she counters and the brand approves, the agreed
-- amount is hers, and the agreement already carries its own history in `proposed_net`, `proposed_at` and
-- `price_approved_at`. This column says nothing about that.
--
-- Values, one per branch that produces an amount:
--   REQUEST         an explicit offer_net in the request body (direct door only)
--   POSTED_RATE     her per-post-type rate in influencer_rates, in the campaign's currency
--   PROFILE_RATE    her influencers.rate_per_campaign_net (the campaign-budget direct path)
--   CAMPAIGN_AMOUNT the campaign's own amount, used only when she has no rate at all
--   NONE            in kind: the gift or voucher is the value and offer_net is null
--
-- NULL on every row written before this column existed: no backfill and no guess from her current rate, because
-- both would be the server inventing a fact it never decided. The read reports NOT_RECORDED for those rows, the
-- same shape `accepted_at`, `deliverables` and `clicks` already use.
--
-- Guarded like every migration since 0074, and numbered 0108 because pushed branches already hold 0104 through
-- 0107: the number is checked against the branches, not only against main.

DO $$
BEGIN
  IF to_regclass('public.invitations') IS NULL THEN
    RAISE NOTICE 'invitations is absent, so no offer source is added here';
    RETURN;
  END IF;

  ALTER TABLE "invitations" ADD COLUMN IF NOT EXISTS "offer_source" text;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invitations_offer_source_ck') THEN
    ALTER TABLE "invitations"
      ADD CONSTRAINT "invitations_offer_source_ck"
      CHECK ("offer_source" IS NULL OR "offer_source" in ('REQUEST', 'POSTED_RATE', 'PROFILE_RATE', 'CAMPAIGN_AMOUNT', 'NONE'));
  END IF;
END $$;
