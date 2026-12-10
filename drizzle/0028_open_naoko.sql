CREATE TYPE "public"."audit_actor_kind" AS ENUM('USER', 'SYSTEM');--> statement-breakpoint
CREATE TYPE "public"."audit_scope" AS ENUM('BRAND', 'PLATFORM');--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" "audit_scope" NOT NULL,
	"organization_id" uuid,
	"actor_user_id" uuid,
	"actor_kind" "audit_actor_kind" NOT NULL,
	"action" text NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_brand_has_org" CHECK ("audit_events"."scope" <> 'BRAND' or "audit_events"."organization_id" is not null),
	CONSTRAINT "audit_events_actor_is_whole" CHECK (("audit_events"."actor_kind" = 'USER' and "audit_events"."actor_user_id" is not null) or ("audit_events"."actor_kind" = 'SYSTEM' and "audit_events"."actor_user_id" is null))
);
--> statement-breakpoint
CREATE INDEX "audit_events_org_idx" ON "audit_events" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_events_created_idx" ON "audit_events" USING btree ("created_at");
--> statement-breakpoint
-- Append-only, enforced where it holds: the application connects as the role that runs the migrations,
-- so it owns this table and a REVOKE would read as a guarantee while enforcing nothing. A trigger stops
-- the ORM, a hand-written statement and a careless future migration alike.
CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: % is refused', TG_OP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON "audit_events" FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
--> statement-breakpoint
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON "audit_events" FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
