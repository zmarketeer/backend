CREATE TYPE "public"."invitation_execution_status" AS ENUM('NOT_BOOKED', 'BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'CONTENT_APPROVED', 'NO_SHOW', 'CANCELED');--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "execution_status" "invitation_execution_status" DEFAULT 'NOT_BOOKED' NOT NULL;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "price_approved_at" timestamp with time zone;--> statement-breakpoint
-- Backfill the execution axis from the old single chain, then move the agreement axis onto the new
-- states. A row that had already been booked, checked in, submitted its content or been published was
-- an agreed deal whose execution had got that far; every other row keeps its agreement and has
-- performed nothing yet. Nothing is invented: a row that never booked stays NOT_BOOKED, and a row that
-- was never published does not become CONTENT_APPROVED.
UPDATE "invitations" SET "execution_status" = (CASE
  WHEN "status" = 'VISIT_BOOKED' THEN 'BOOKED'
  WHEN "status" = 'CHECKED_IN' THEN 'CHECKED_IN'
  WHEN "status" = 'CONTENT_SUBMITTED' THEN 'CONTENT_SUBMITTED'
  WHEN "status" IN ('PUBLISHED', 'COMPLETED') THEN 'CONTENT_APPROVED'
  ELSE 'NOT_BOOKED'
END)::"invitation_execution_status";--> statement-breakpoint
UPDATE "invitations" SET "status" = 'COMPLETED'
WHERE "status" IN ('VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED');
