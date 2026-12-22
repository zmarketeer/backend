-- Where a metric row came from: DEMO or MEASURED (the provenance the table never carried).
--
-- The fault was never that the numbers were seeded - a demo is supposed to have demo data. It was that nothing said
-- so, and a job that drifted them by 0.4% a day made them look alive. This column is the answer: a row is either a
-- platform reading or it is not.
--
-- Three writers have ever touched this table:
--   * runMetricsSnapshot (removed in faca4ee)  - invented the drift.              -> DEMO
--   * src/db/seed-data.ts                      - demo history with a trend.        -> DEMO
--   * the social sweep's recordGrantSuccess    - a real read, behind SOCIAL_SWEEP_ENABLED. -> MEASURED
-- Every row that exists now is labelled DEMO, because nothing can tell a seeded row from a drifted one and neither
-- was measured. A measured row written by the sweep would be labelled DEMO by this backfill - the safe direction:
-- it understates what we hold rather than claiming a measurement we cannot prove. SOCIAL_SWEEP_ENABLED is unset in
-- production, so no such row exists there today.
--
-- New writes default MEASURED and only a real read writes one; the seed states DEMO explicitly. A check constraint
-- keeps the two the only values, so a third cannot appear without someone deciding what it means.
--
-- Guarded like every migration since 0074, and numbered 0113 because 0112 is the coverage daily table.

DO $$
BEGIN
  IF to_regclass('public.metric_snapshots') IS NULL THEN
    RAISE NOTICE 'metric_snapshots is absent, so no source column is added here';
    RETURN;
  END IF;

  -- Added nullable with the default already on it, so a build still serving during the swap that inserts without
  -- naming this column gets MEASURED rather than a failure. Nothing is made required by an ALTER COLUMN here: the
  -- requirement travels in the check below, together with the set of values, and the default is what keeps an old
  -- build's insert working.
  ALTER TABLE "metric_snapshots" ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'MEASURED';

  -- Everything that exists now predates provenance, so it is DEMO by definition rather than by inference.
  UPDATE "metric_snapshots" SET "source" = 'DEMO' WHERE "source" IS NULL;

  -- One rule, not two: a row must say where it came from, and there are exactly two answers. A NULL cannot slip
  -- through this the way it slips through a bare "in (...)" check, because the requirement is stated here too.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'metric_snapshots_source_ck') THEN
    ALTER TABLE "metric_snapshots"
      ADD CONSTRAINT "metric_snapshots_source_ck"
      CHECK ("source" IS NOT NULL AND "source" in ('DEMO', 'MEASURED'));
  END IF;
END $$;
