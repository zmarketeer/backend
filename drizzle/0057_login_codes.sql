-- A login code a person asked for, and the state of that request.
--
-- The code is never stored: `code_hash` is what a leaked dump would reveal, and it reveals nothing usable.
-- `attempts` lives on the row rather than in memory, so a restart cannot reset somebody's budget of guesses,
-- and `consumed_at` is what makes a code single-use - the reset-token discipline on a much shorter clock.
CREATE TABLE "login_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"channel" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "login_codes" ADD CONSTRAINT "login_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "login_codes_user_idx" ON "login_codes" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "login_codes_expiry_idx" ON "login_codes" USING btree ("expires_at");
