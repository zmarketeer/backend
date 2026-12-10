ALTER TABLE "messages" ADD COLUMN "attachment_key" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "attachment_mime" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "attachment_name" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "attachment_bytes" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "attachment_duration_seconds" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_attachment_ck" CHECK (("messages"."attachment_key" IS NULL AND "messages"."attachment_mime" IS NULL AND "messages"."attachment_name" IS NULL AND "messages"."attachment_bytes" IS NULL)
     OR ("messages"."attachment_key" IS NOT NULL AND "messages"."attachment_mime" IS NOT NULL AND "messages"."attachment_name" IS NOT NULL AND "messages"."attachment_bytes" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_attachment_duration_ck" CHECK ("messages"."attachment_duration_seconds" IS NULL OR "messages"."attachment_key" IS NOT NULL);