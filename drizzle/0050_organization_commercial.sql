-- Two fields the organization screen needs and the table never had: the client's own registration
-- number, and the staff account that looks after them. Both nullable, because an organization created
-- before today has neither and a screen has to be able to say so rather than show a blank.
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "commercial_register" text;
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "account_manager_user_id" uuid;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "organizations" ADD CONSTRAINT "organizations_account_manager_user_id_users_id_fk" FOREIGN KEY ("account_manager_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
