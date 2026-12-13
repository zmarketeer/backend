-- The scope a session is signed in under, carried on the refresh token.
--
-- The access token now names the brand (and optionally the branch) a request belongs to, so the scope
-- has to survive a refresh: without these two columns, refreshing would mint a token with no claim and
-- the next request would land on nothing. The pair is what the switch endpoint rotates, and it is null
-- for an influencer or a platform admin, whose sessions are not scoped to a brand at all.
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "brand_id" uuid;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "branch_id" uuid;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
