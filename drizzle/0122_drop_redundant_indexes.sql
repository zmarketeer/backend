-- Five indexes whose columns are a leading prefix of a wider index on the same table with the same
-- predicate. The wider index serves every lookup the narrow one serves, so the narrow one is write cost
-- only. No exact duplicate pairs exist in this database.
--
-- Every affected table is small (the largest is campaign_gift_fee_accruals), so this is an instant drop.
--
-- Guarded like every migration since 0074, and written as one statement because the runner sends the file
-- as a single query.

DO $$
BEGIN
  -- prefix of campaign_branch_slots_window_uq (campaign_id, branch_id, weekday, starts_at, ends_at)
  IF to_regclass('public.campaign_branch_slots') IS NOT NULL THEN
    DROP INDEX IF EXISTS "campaign_branch_slots_campaign_idx";
  END IF;

  -- prefix of campaign_gift_fee_accruals_participant_uq (campaign_id, invitation_id)
  IF to_regclass('public.campaign_gift_fee_accruals') IS NOT NULL THEN
    DROP INDEX IF EXISTS "campaign_gift_fee_accruals_campaign_idx";
  END IF;

  -- prefix of influencer_rates_uq (influencer_id, type, currency)
  IF to_regclass('public.influencer_rates') IS NOT NULL THEN
    DROP INDEX IF EXISTS "influencer_rates_influencer_idx";
  END IF;

  -- prefix of organization_ratings_triple_uq (organization_id, campaign_id, influencer_id)
  IF to_regclass('public.organization_ratings') IS NOT NULL THEN
    DROP INDEX IF EXISTS "organization_ratings_org_idx";
  END IF;

  -- prefix of scraping_accounts_provider_label_idx (provider, label)
  IF to_regclass('public.scraping_accounts') IS NOT NULL THEN
    DROP INDEX IF EXISTS "scraping_accounts_provider_idx";
  END IF;
END $$;
