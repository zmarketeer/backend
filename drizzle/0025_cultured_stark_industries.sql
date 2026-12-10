CREATE TYPE "public"."influencer_account_status" AS ENUM('PENDING', 'VERIFIED');--> statement-breakpoint
ALTER TABLE "influencer_accounts" ADD COLUMN "status" "influencer_account_status" DEFAULT 'VERIFIED' NOT NULL;--> statement-breakpoint
ALTER TABLE "influencer_accounts" ADD COLUMN "formats" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "influencer_accounts" ADD COLUMN "credibility_score" integer;