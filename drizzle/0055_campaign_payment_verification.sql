-- Money arrives, then one person says they saw it arrive.
--
-- The order Ahmed settled is: the brand pays and uploads its receipt, an admin checks the transfer really
-- landed and the cost is right, and that one approval starts the campaign. The approval therefore has to
-- record that someone verified the transfer, not merely that a file was uploaded - an uploaded image is a
-- claim, and the review exists because it is not proof.
--
-- Two new states carry that order. COLLECTING_RESPONSES is the campaign with its invitations out and its
-- answers still arriving; PAID_AWAITING_VERIFICATION is money in and the campaign deliberately not
-- running. Both are added before ACTIVE so the enum reads in the order a campaign moves.
ALTER TYPE "public"."campaign_status" ADD VALUE IF NOT EXISTS 'COLLECTING_RESPONSES' BEFORE 'ACTIVE';
--> statement-breakpoint
ALTER TYPE "public"."campaign_status" ADD VALUE IF NOT EXISTS 'PAID_AWAITING_VERIFICATION' BEFORE 'ACTIVE';
--> statement-breakpoint
-- Who verified the transfer and when. Null means nobody has, and the approval refuses in that state
-- rather than treating a missing verification as a pass.
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "verified_by_user_id" uuid REFERENCES "users"("id");
--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone;
