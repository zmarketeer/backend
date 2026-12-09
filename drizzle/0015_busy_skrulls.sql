CREATE TYPE "public"."influencer_approval_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED');--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN "approval_status" "influencer_approval_status" DEFAULT 'APPROVED' NOT NULL;--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN "rejection_reason" text;