CREATE TYPE "public"."notification_action_kind" AS ENUM('primary', 'secondary');--> statement-breakpoint
CREATE TYPE "public"."notification_actor_kind" AS ENUM('influencer', 'brand', 'staff', 'system');--> statement-breakpoint
CREATE TYPE "public"."notification_category" AS ENUM('campaigns', 'coverages', 'invitations', 'messages', 'branches_visits', 'payments', 'verification_licences', 'system', 'disputes');--> statement-breakpoint
CREATE TYPE "public"."notification_status" AS ENUM('requires_action', 'deadline', 'amount', 'none');--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"category" "notification_category" NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"body_params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid,
	"subject_names" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_kind" "notification_actor_kind",
	"actor_id" uuid,
	"actor_name" text,
	"actor_initials" text,
	"read_at" timestamp with time zone,
	"status" "notification_status" DEFAULT 'none' NOT NULL,
	"status_label" text,
	"deadline_at" timestamp with time zone,
	"amount" integer,
	"currency" text,
	"urgent" boolean DEFAULT false NOT NULL,
	"action_label" text NOT NULL,
	"action_kind" "notification_action_kind" DEFAULT 'secondary' NOT NULL,
	"action_target" text NOT NULL,
	"icon" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_user_created_idx" ON "notifications" USING btree ("user_id","created_at");