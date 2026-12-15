-- Pools, the accounts they draw on, and the ordered list of pools each job may use.
--
-- An account is an account at a metered provider; a pool is a named set of them that one job draws on.
-- Splitting the two is what lets a job be moved onto its own accounts when it starts getting refused,
-- instead of every job degrading together. The same account can sit in several pools, and its own
-- monthly allowance is then shared across them - that is the plan being real, and it is shown per
-- account on the console rather than hidden.
--
-- A pool holds no counter. The ceilings stay the global monthly money ceiling and each account's own
-- call allowances; a third ceiling per pool would be a number split across accounts with no way to say
-- which one spent it. A pool is routing: which accounts, at what priority, how many at once, and the one
-- provider its calls are shaped by.
CREATE TABLE IF NOT EXISTS "scraping_pools" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"purpose" text,
	"provider" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"max_active_accounts" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scraping_pools_name_idx" ON "scraping_pools" USING btree ("name");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scraping_pool_accounts" (
	"pool_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scraping_pool_accounts_pool_id_account_id_pk" PRIMARY KEY("pool_id","account_id")
);
--> statement-breakpoint
ALTER TABLE "scraping_pool_accounts" ADD CONSTRAINT "scraping_pool_accounts_pool_id_scraping_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "scraping_pools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scraping_pool_accounts" ADD CONSTRAINT "scraping_pool_accounts_account_id_scraping_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "scraping_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scraping_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"pools" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scraping_jobs_name_idx" ON "scraping_jobs" USING btree ("name");--> statement-breakpoint
-- Observability, not enforcement: which pool a read or a reservation came from, so the question "which
-- job spent this account's month" has an answer. Neither column is read by any ceiling.
DO $$
BEGIN
  IF to_regclass('public.social_fetch_log') IS NOT NULL THEN
    ALTER TABLE "social_fetch_log" ADD COLUMN IF NOT EXISTS "pool" text;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.social_spend_reservations') IS NOT NULL THEN
    ALTER TABLE "social_spend_reservations" ADD COLUMN IF NOT EXISTS "pool" text;
  END IF;
END $$;
--> statement-breakpoint
-- How many items a read returned, so a pool's statistics can say what its calls bought rather than only
-- how many of them there were. Written by the collector that made the call, never by a counter job.
DO $$
BEGIN
  IF to_regclass('public.social_fetch_log') IS NOT NULL THEN
    ALTER TABLE "social_fetch_log" ADD COLUMN IF NOT EXISTS "items" integer;
  END IF;
END $$;
--> statement-breakpoint
-- Which scraping account paid for the call. `account_id` on this table is the influencer's account; the
-- account view needs the one the provider bills, and that is the unit its ceilings belong to.
DO $$
BEGIN
  IF to_regclass('public.social_fetch_log') IS NOT NULL THEN
    ALTER TABLE "social_fetch_log" ADD COLUMN IF NOT EXISTS "scraping_account_id" uuid;
  END IF;
END $$;
