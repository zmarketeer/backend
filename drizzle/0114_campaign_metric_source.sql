-- Where a campaign's daily figures came from: DEMO, MEASURED, MIXED, or nothing said.
--
-- The campaign report and its series read carried no source at all, so a screen drawing a seeded campaign's history
-- had no way to say so: the numbers looked like readings because nothing in the response contradicted that. This
-- column is the answer, and it travels through both reads.
--
-- Three things have ever written this table:
--   * src/db/seed-data.ts        - fourteen days of invented history with a trend.  -> DEMO
--   * bumpMetric (a click, a coupon, a visit recorded)                              -> MEASURED
--   * a bump landing on a row that already existed (the seed's today row)           -> MIXED
--
-- Existing rows are left NULL, and that is deliberate rather than unfinished. A row's day can have been written by
-- the seed, by a real event on that day, or by both, and nothing recorded which: the seed's window is not
-- reconstructable from the row and a bump leaves no trace of itself. Labelling them DEMO would be a plausible guess
-- that is wrong for every row a real click landed on; labelling them MEASURED would be worse. NULL says what is true,
-- that nobody knows, and both reads report it as unknown instead of choosing. From this deploy on, every writer
-- states its source.
--
-- No default, unlike metric_snapshots.source: there the only writer is a platform read, so a row that exists is a
-- reading. Here the seed and real activity write the same table, so a default would be a claim nobody made.
-- MIXED is a legal row value as well as a window value, because a day the seed wrote and a click later landed on
-- carries both at once.
--
-- Guarded like every migration since 0074, and numbered 0114 because 0113 is the snapshot source column.

DO $$
BEGIN
  IF to_regclass('public.campaign_daily_metrics') IS NULL THEN
    RAISE NOTICE 'campaign_daily_metrics is absent, so no source column is added here';
    RETURN;
  END IF;

  -- Nullable, with no default: an insert from a build still serving during the swap that does not name this column
  -- writes an unknown row, which is the honest outcome, rather than failing or claiming a source.
  ALTER TABLE "campaign_daily_metrics" ADD COLUMN IF NOT EXISTS "source" text;

  -- One rule, and it permits the absence: the check says which values are allowed, not that a value is required.
  -- A NULL passes it, which is the point.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_daily_metrics_source_ck') THEN
    ALTER TABLE "campaign_daily_metrics"
      ADD CONSTRAINT "campaign_daily_metrics_source_ck"
      CHECK ("source" in ('DEMO', 'MEASURED', 'MIXED'));
  END IF;
END $$;
