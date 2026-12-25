-- What the four scraping screens need that the schema could not answer.
--
-- Three columns, all additive, and one factual backfill:
--
--   scraping_accounts.quota_unit    a plan is billed in requests or in compute units, and a bar that reads
--                                   "420/500" without the unit is a number two providers read differently.
--                                   Default REQUESTS, and every existing apify row is set to COMPUTE_UNITS
--                                   because that is what Apify bills in - a fact about the provider, not a guess.
--   scraping_accounts.plan          the plan's own name, typed by a person. Null until somebody types one.
--   scraping_pools.rotation_strategy how the pool picks between its accounts: ROUND_ROBIN (the behaviour the
--                                   pool already has), PRIORITY, or LEAST_USED. Default ROUND_ROBIN so no
--                                   existing pool changes behaviour by being migrated.
--
-- Nothing is dropped, renamed or rewritten, and no running worker reads a column that changes shape.
--
-- Guarded like every migration since 0074.

DO $$
BEGIN
  IF to_regclass('public.scraping_accounts') IS NULL OR to_regclass('public.scraping_pools') IS NULL THEN
    RAISE NOTICE 'scraping_accounts or scraping_pools is absent, so the console contract columns are not added here';
    RETURN;
  END IF;

  ALTER TABLE "scraping_accounts" ADD COLUMN IF NOT EXISTS "quota_unit" text NOT NULL DEFAULT 'REQUESTS';
  ALTER TABLE "scraping_accounts" ADD COLUMN IF NOT EXISTS "plan" text;

  -- Factual, not invented: Apify bills in compute units. Only rows that still carry the default are touched,
  -- so a unit somebody set by hand is never overwritten.
  UPDATE "scraping_accounts" SET "quota_unit" = 'COMPUTE_UNITS'
   WHERE "provider" = 'apify' AND "quota_unit" = 'REQUESTS';

  ALTER TABLE "scraping_pools" ADD COLUMN IF NOT EXISTS "rotation_strategy" text NOT NULL DEFAULT 'ROUND_ROBIN';

  -- How long a read took, written by the fetchers themselves. Null on every row that predates it, and the
  -- screen says "no measurement yet" rather than an average over rows that never carried one.
  IF to_regclass('public.social_fetch_log') IS NOT NULL THEN
    ALTER TABLE "social_fetch_log" ADD COLUMN IF NOT EXISTS "duration_ms" integer;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scraping_accounts_quota_unit_ck') THEN
    ALTER TABLE "scraping_accounts" ADD CONSTRAINT "scraping_accounts_quota_unit_ck"
      CHECK ("quota_unit" IN ('REQUESTS', 'COMPUTE_UNITS'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scraping_pools_rotation_strategy_ck') THEN
    ALTER TABLE "scraping_pools" ADD CONSTRAINT "scraping_pools_rotation_strategy_ck"
      CHECK ("rotation_strategy" IN ('ROUND_ROBIN', 'PRIORITY', 'LEAST_USED'));
  END IF;
END $$;
