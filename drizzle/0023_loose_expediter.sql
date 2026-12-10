CREATE TYPE "public"."conversation_kind" AS ENUM('ADMIN_INFLUENCER', 'ADMIN_BRAND', 'BRAND_INFLUENCER');--> statement-breakpoint
CREATE TYPE "public"."conversation_side" AS ENUM('PLATFORM', 'BRAND', 'INFLUENCER');--> statement-breakpoint
CREATE TYPE "public"."message_ref_kind" AS ENUM('CAMPAIGN', 'INVITATION', 'COVERAGE');--> statement-breakpoint
CREATE TABLE "conversation_reads" (
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"last_read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_reads_conversation_id_user_id_pk" PRIMARY KEY("conversation_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "conversation_kind" NOT NULL,
	"influencer_id" uuid,
	"brand_id" uuid,
	"created_by_user_id" uuid,
	"last_message_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_subjects_ck" CHECK (("conversations"."kind" = 'ADMIN_INFLUENCER' AND "conversations"."influencer_id" IS NOT NULL AND "conversations"."brand_id" IS NULL)
     OR ("conversations"."kind" = 'ADMIN_BRAND' AND "conversations"."brand_id" IS NOT NULL AND "conversations"."influencer_id" IS NULL)
     OR ("conversations"."kind" = 'BRAND_INFLUENCER' AND "conversations"."brand_id" IS NOT NULL AND "conversations"."influencer_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"sender_user_id" uuid,
	"sender_side" "conversation_side" NOT NULL,
	"sender_name" text NOT NULL,
	"body" text NOT NULL,
	"client_nonce" text,
	"ref_kind" "message_ref_kind",
	"ref_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_ref_ck" CHECK (("messages"."ref_kind" IS NULL AND "messages"."ref_id" IS NULL) OR ("messages"."ref_kind" IS NOT NULL AND "messages"."ref_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "conversation_reads" ADD CONSTRAINT "conversation_reads_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_reads" ADD CONSTRAINT "conversation_reads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_influencer_id_influencers_id_fk" FOREIGN KEY ("influencer_id") REFERENCES "public"."influencers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_user_id_users_id_fk" FOREIGN KEY ("sender_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_reads_user_idx" ON "conversation_reads" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_admin_influencer_uq" ON "conversations" USING btree ("influencer_id") WHERE "conversations"."kind" = 'ADMIN_INFLUENCER';--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_admin_brand_uq" ON "conversations" USING btree ("brand_id") WHERE "conversations"."kind" = 'ADMIN_BRAND';--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_brand_influencer_uq" ON "conversations" USING btree ("brand_id","influencer_id") WHERE "conversations"."kind" = 'BRAND_INFLUENCER';--> statement-breakpoint
CREATE INDEX "conversations_last_message_idx" ON "conversations" USING btree ("last_message_at");--> statement-breakpoint
CREATE INDEX "messages_conversation_created_idx" ON "messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_client_nonce_uq" ON "messages" USING btree ("conversation_id","sender_user_id","client_nonce") WHERE "messages"."client_nonce" IS NOT NULL;