CREATE TYPE "public"."payment_status" AS ENUM('SUBMITTED', 'APPROVED', 'REJECTED');--> statement-breakpoint
ALTER TYPE "public"."campaign_status" ADD VALUE 'AWAITING_APPROVAL' BEFORE 'ACTIVE';--> statement-breakpoint
ALTER TYPE "public"."campaign_status" ADD VALUE 'AWAITING_PAYMENT' BEFORE 'ACTIVE';--> statement-breakpoint
ALTER TYPE "public"."invitation_status" ADD VALUE 'PRICED' BEFORE 'DECLINED';--> statement-breakpoint
ALTER TYPE "public"."invitation_status" ADD VALUE 'PUBLISHED' BEFORE 'COMPLETED';--> statement-breakpoint
CREATE TABLE "campaign_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"currency" varchar(3) NOT NULL,
	"fee_rate_bp" integer NOT NULL,
	"receipt_key" text NOT NULL,
	"reference" text,
	"status" "payment_status" DEFAULT 'SUBMITTED' NOT NULL,
	"submitted_by_user_id" uuid NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_by_user_id" uuid,
	"reviewed_at" timestamp with time zone,
	"review_note" text
);
--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "proposed_net" integer;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "proposed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD CONSTRAINT "campaign_payments_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD CONSTRAINT "campaign_payments_submitted_by_user_id_users_id_fk" FOREIGN KEY ("submitted_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_payments" ADD CONSTRAINT "campaign_payments_reviewed_by_user_id_users_id_fk" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_payments_campaign_idx" ON "campaign_payments" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "campaign_payments_status_idx" ON "campaign_payments" USING btree ("status");