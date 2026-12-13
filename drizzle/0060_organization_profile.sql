-- The organization page, completed: the five things the screen draws and the platform never held.
--
-- `about` and `website` are the organization's own words, typed in the console, so they are stored as
-- typed and empty stays empty rather than being computed into a sentence. `is_verified` is a person's
-- decision and nothing else: `verified_at` and `verified_by_user_id` record who made it and when, so a
-- badge on a screen can always be traced to somebody. `payment_commitment_pct` is added now and stays
-- null: nothing on the platform records whether a brand paid on time until the settlement ledger exists,
-- and a percentage with no source behind it would be a number the API cannot stand behind.
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "about" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "website" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "is_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "verified_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "payment_commitment_pct" integer;--> statement-breakpoint

-- An organization's own handles. influencer_accounts belong to an influencer, so they cannot carry this,
-- and a branch does not get accounts of its own: the organization is the party the brand speaks for.
CREATE TABLE IF NOT EXISTS "organization_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"platform" "platform_key" NOT NULL,
	"handle" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "organization_accounts" ADD CONSTRAINT "organization_accounts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "organization_accounts_uq" ON "organization_accounts" USING btree ("organization_id","platform","handle");
