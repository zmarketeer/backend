-- The saved-group tables, forward.
--
-- 0031_influencer_groups carries these same definitions, and it never ran: its journal entry
-- (`when` 1796889652603) is older than the entry that was already applied ahead of it
-- (0030_campaign_decision_reason, 1796890000000). The runner applies only entries newer than the
-- newest row in drizzle.__drizzle_migrations, so 0031 was skipped at that deploy and at every
-- deploy since, silently, while the deploy reported success. Production has had the groups code
-- and no groups tables because of it.
--
-- This file is the fix, and it is forward-only: the journal is left exactly as it is, so the next
-- person can read what happened rather than a timestamp edited to satisfy a comparator. Every
-- statement is idempotent, because the tables may already exist where someone created them by
-- hand, and because 0031 could still apply on a fresh database where its ordering holds.
CREATE TABLE IF NOT EXISTS "influencer_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brand_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "influencer_group_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"influencer_id" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "influencer_groups_brand_name_key" ON "influencer_groups" USING btree ("brand_id","name_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "influencer_group_members_group_influencer" ON "influencer_group_members" USING btree ("group_id","influencer_id");
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "influencer_group_members" ADD CONSTRAINT "influencer_group_members_group_id_influencer_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."influencer_groups"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "influencer_group_members" ADD CONSTRAINT "influencer_group_members_influencer_id_influencers_id_fk" FOREIGN KEY ("influencer_id") REFERENCES "public"."influencers"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "influencer_groups" ADD CONSTRAINT "influencer_groups_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "influencer_groups" ADD CONSTRAINT "influencer_groups_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
