-- One coverage's counters on one day (WORK.md item 36), beside the campaign's daily table rather than instead of it.
--
-- A campaign's numbers are a sum of posts, and a sum cannot tell you which post moved. This table is keyed by the
-- coverage for that reason. campaign_daily_metrics is untouched: it answers what the campaign did that day, and one
-- table serving two questions is how the two start disagreeing.
--
-- The counters are cumulative as the platform reports them, so the change between two days is computed from two rows
-- by coverage-daily.ts and never stored here. A row exists only for a day that was actually read; a day with no
-- reading has no row, which is how a series says "nothing here" instead of drawing a zero. Each counter is nullable
-- for the same reason: a read that carried no comment count is not a reading of zero comments.
--
-- Guarded like every migration since 0074, and numbered 0112 because 0111 is the account facts.

DO $$
BEGIN
  IF to_regclass('public.coverages') IS NULL THEN
    RAISE NOTICE 'coverages is absent, so no coverage daily table is created here';
    RETURN;
  END IF;

  CREATE TABLE IF NOT EXISTS "coverage_daily_metrics" (
    "coverage_id" uuid NOT NULL REFERENCES "coverages"("id") ON DELETE CASCADE,
    "day" date NOT NULL,
    "views" integer,
    "likes" integer,
    "comments" integer,
    "shares" integer,
    "saves" integer,
    "read_at" timestamp with time zone NOT NULL,
    CONSTRAINT "coverage_daily_metrics_pk" PRIMARY KEY ("coverage_id", "day")
  );
END $$;
