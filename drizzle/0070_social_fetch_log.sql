-- Every pull a collector made, with the answer behind it.
--
-- A number on a card has to be traceable to the run that produced it, and a pull that failed has to be
-- a recorded failure rather than an absence somebody later reads as zero. One row per attempt, the
-- provider's own item kept whole, and nothing updated afterwards: this is a log, not a state.

--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "social_fetch_log" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "account_id" uuid REFERENCES "influencer_accounts"("id") ON DELETE CASCADE,
  "platform" text NOT NULL,
  "strategy" text,
  "ok" boolean NOT NULL,
  "failure_code" text,
  "failure_detail" text,
  "fetched_at" timestamp with time zone NOT NULL,
  "raw" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "social_fetch_log_account_idx" ON "social_fetch_log" ("account_id", "fetched_at");
--> statement-breakpoint
-- A day the provider did not publish a follower count for has no point, which is not the same fact as
-- zero followers. The collector wrote 0 for it while the column was NOT NULL.
ALTER TABLE "metric_snapshots" ALTER COLUMN "followers" DROP NOT NULL;
