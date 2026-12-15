-- The profile sync clock, and the ledger that keeps a metered provider inside a monthly dollar ceiling.
--
-- Two things this schema has never held. The first is when an account's profile last answered with
-- numbers: WORK.md item 21 asks for a read every fifteen days, and without a stored "last good read"
-- the sweep has to choose between reading every account every day (paying again for numbers that did
-- not change) and not reading at all. The handle and the grant's updated_at are stored beside it so a
-- rename or a reissued token is visible from rows this deployment owns, without paying to ask.
--
-- The second is money. `social_key_usage` counts calls, and a call that returns a thousand results
-- costs a thousand times one that returns a single result, so a plan inside its call ceiling can still
-- overspend its month. A reservation is written before each call, for that call's worst case, and the
-- provider is told the same figure as its own cap. States are deliberately four rather than two:
-- `unknown` is a call whose outcome could not be established, and it keeps holding its money until the
-- month rolls over, because releasing it would be betting that a call we never saw answered was free.
CREATE TABLE IF NOT EXISTS "social_profile_sync_state" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"last_ok_at" timestamp with time zone NOT NULL,
	"handle_at_last_ok" text NOT NULL,
	"grant_updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "social_profile_sync_state" ADD CONSTRAINT "social_profile_sync_state_account_id_influencer_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."influencer_accounts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "social_spend_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"month_start" timestamp with time zone NOT NULL,
	"dispatch_id" text NOT NULL,
	"reserved_usd" numeric(12, 6) NOT NULL,
	"state" text DEFAULT 'reserved' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "social_spend_reservations_state_ck" CHECK ("state" in ('reserved', 'spent', 'unknown', 'released')),
	CONSTRAINT "social_spend_reservations_usd_ck" CHECK ("reserved_usd" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "social_spend_reservations_dispatch_uq" ON "social_spend_reservations" USING btree ("dispatch_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "social_spend_reservations_month_idx" ON "social_spend_reservations" USING btree ("month_start");
