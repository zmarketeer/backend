-- The tokens an influencer's authorisation produced, one row per account. A credential, kept apart from
-- the account row it describes: a token expires on its own clock, and the sweep has to be able to read
-- an account whose grant is stale and say so rather than treat the account as never read.
CREATE TABLE IF NOT EXISTS "social_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"platform" "platform_key" NOT NULL,
	"external_account_id" text NOT NULL,
	"access_token" text NOT NULL,
	"refresh_token" text,
	"expires_at" timestamp with time zone,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "social_grants" ADD CONSTRAINT "social_grants_account_id_influencer_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."influencer_accounts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "social_grants_account_uq" ON "social_grants" USING btree ("account_id");
