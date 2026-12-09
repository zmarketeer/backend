ALTER TABLE "coverages" ADD COLUMN "views" integer;--> statement-breakpoint
ALTER TABLE "coverages" ADD COLUMN "likes" integer;--> statement-breakpoint
ALTER TABLE "coverages" ADD COLUMN "comments" integer;--> statement-breakpoint
ALTER TABLE "coverages" ADD COLUMN "metrics_read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coverages" ADD COLUMN "metrics_note" text;