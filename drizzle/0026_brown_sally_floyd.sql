CREATE TYPE "public"."brand_member_event_action" AS ENUM('UPDATED', 'REMOVED');--> statement-breakpoint
CREATE TABLE "brand_member_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brand_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"target_user_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"action" "brand_member_event_action" NOT NULL,
	"from_role" "user_role",
	"to_role" "user_role",
	"from_branch_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"to_branch_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "brand_member_events" ADD CONSTRAINT "brand_member_events_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_member_events" ADD CONSTRAINT "brand_member_events_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_member_events" ADD CONSTRAINT "brand_member_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "brand_member_events_brand_idx" ON "brand_member_events" USING btree ("brand_id","created_at");