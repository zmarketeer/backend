-- Scraping accounts: one row per account at a metered provider, with its credential sealed.
--
-- Until now a provider credential was configuration: `SOCIAL_SCRAPER_KEYS` held a JSON list and the pool
-- read it at boot. That is one key per deployment and no way to add, disable or inspect one without a
-- redeploy, and it cannot show why a key stopped answering. This table makes an account a row: the
-- provider is a column, so a new provider is data rather than a code change, and the credential is
-- sealed with `PROVIDER_CREDENTIAL_KEY` so a copy of the database is not a copy of the keys.
--
-- The ceilings here are calls, not money. They are the plan's own allowance and can only narrow what the
-- dollar ceiling in `social_spend_reservations` already permits; when the two disagree the money wins.
CREATE TABLE IF NOT EXISTS "scraping_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"secret_sealed" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"hourly_call_ceiling" integer,
	"monthly_call_ceiling" integer,
	"last_used_at" timestamp with time zone,
	"last_ok_at" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scraping_accounts_provider_label_idx" ON "scraping_accounts" USING btree ("provider","label");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scraping_accounts_provider_idx" ON "scraping_accounts" USING btree ("provider");--> statement-breakpoint
-- A refusal now carries the provider's own words beside the reason code, so the console can say why an
-- account is resting without anyone reading a log.
--
-- The table is created here if it is missing rather than assumed: production answered "relation
-- social_key_cooldowns does not exist" on this statement, which means 0052's tables are not in that
-- database even though the migration is recorded. A migration that assumes a table it did not create
-- stops the container from starting, and a feature that is switched off must never be able to do that.
DO $$
BEGIN
  IF to_regclass('public.social_key_cooldowns') IS NULL THEN
    CREATE TABLE "social_key_cooldowns" (
      "key_id" text PRIMARY KEY NOT NULL,
      "until" timestamp with time zone NOT NULL,
      "reason" text,
      "detail" text,
      "set_at" timestamp with time zone DEFAULT now() NOT NULL
    );
  ELSE
    ALTER TABLE "social_key_cooldowns" ADD COLUMN IF NOT EXISTS "detail" text;
  END IF;
  IF to_regclass('public.social_key_usage') IS NULL THEN
    CREATE TABLE "social_key_usage" (
      "key_id" text NOT NULL,
      "window" text NOT NULL,
      "window_start" timestamp with time zone NOT NULL,
      "used" integer DEFAULT 0 NOT NULL,
      CONSTRAINT "social_key_usage_window_ck" CHECK ("window" in ('hour', 'month')),
      CONSTRAINT "social_key_usage_used_ck" CHECK ("used" >= 0),
      CONSTRAINT "social_key_usage_key_id_window_window_start_pk" PRIMARY KEY("key_id","window","window_start")
    );
  END IF;
END $$;
