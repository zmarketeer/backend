CREATE TYPE "public"."campaign_payment_model" AS ENUM('PER_INFLUENCER', 'CAMPAIGN_TOTAL');--> statement-breakpoint
CREATE TYPE "public"."campaign_type_key" AS ENUM('BRANCH_VISIT', 'DELIVERY_REVIEW', 'POST_SHARE', 'POST_PUBLISH');--> statement-breakpoint
CREATE TABLE "campaign_gifts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"gift_name" text NOT NULL,
	"description" text,
	"quantity" integer,
	"price" integer,
	"currency" varchar(3) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "campaign_platforms" (
	"campaign_id" uuid NOT NULL,
	"platform" "platform_key" NOT NULL,
	CONSTRAINT "campaign_platforms_campaign_id_platform_pk" PRIMARY KEY("campaign_id","platform")
);
--> statement-breakpoint
CREATE TABLE "campaign_types" (
	"campaign_id" uuid NOT NULL,
	"type" "campaign_type_key" NOT NULL,
	CONSTRAINT "campaign_types_campaign_id_type_pk" PRIMARY KEY("campaign_id","type")
);
--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "payment_model" "campaign_payment_model";--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "amount_per_influencer" integer;--> statement-breakpoint
ALTER TABLE "campaign_gifts" ADD CONSTRAINT "campaign_gifts_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_platforms" ADD CONSTRAINT "campaign_platforms_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_types" ADD CONSTRAINT "campaign_types_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_gifts_campaign_idx" ON "campaign_gifts" USING btree ("campaign_id");--> statement-breakpoint
-- Every campaign that existed before this column was budget-based, so it is backfilled rather than
-- left null: null means "this campaign offers no money", which would be a false statement about them.
UPDATE "campaigns" SET "payment_model" = 'CAMPAIGN_TOTAL' WHERE "payment_model" IS NULL;
