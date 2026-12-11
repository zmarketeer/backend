-- The guarantee period as history, not as one row that is edited: a line is released its campaign's end
-- plus the hours that were in force at that end, so a change applies from now on and never rewrites a
-- line that was already released. The seed row carries no author, because a seed is not a change.
CREATE TABLE IF NOT EXISTS "guarantee_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hours" integer NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"changed_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "guarantee_periods" ADD CONSTRAINT "guarantee_periods_changed_by_user_id_users_id_fk" FOREIGN KEY ("changed_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "guarantee_periods_effective_idx" ON "guarantee_periods" USING btree ("effective_from");
--> statement-breakpoint
INSERT INTO "guarantee_periods" ("hours", "effective_from") VALUES (72, '1970-01-01T00:00:00Z');
