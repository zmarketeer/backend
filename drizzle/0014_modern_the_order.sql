CREATE TYPE "public"."coverage_decider_kind" AS ENUM('BRAND', 'PLATFORM', 'UNKNOWN');--> statement-breakpoint
ALTER TABLE "coverages" ADD COLUMN "decider_kind" "coverage_decider_kind";--> statement-breakpoint
-- Rows decided before this column existed: the platform's decisions recorded a reviewer, so those are
-- PLATFORM; everything else is UNKNOWN rather than assumed to be the brand.
UPDATE "coverages" SET "decider_kind" = (CASE WHEN "reviewed_by" IS NOT NULL THEN 'PLATFORM' ELSE 'UNKNOWN' END)::coverage_decider_kind WHERE "reviewed_at" IS NOT NULL;
