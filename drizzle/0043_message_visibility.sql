-- The platform writes down what it decided about a thread, and the two sides of that thread must not
-- see it. Visibility is a column on the message rather than a second table, because a note is a
-- message with one reader instead of two, and a parallel table would need its own ordering, its own
-- attachment rules and its own idea of what a thread's newest thing is.
--
-- Everything a party reads already goes through one of four paths: the thread page, the preview, the
-- unread count and the notification emitter. Each of them now filters on this column, and the note is
-- invisible to all four.
CREATE TYPE "public"."message_visibility" AS ENUM('PUBLIC', 'INTERNAL');--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "visibility" "public"."message_visibility" DEFAULT 'PUBLIC' NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_internal_no_ref_ck" CHECK ("messages"."visibility" = 'PUBLIC' OR ("messages"."ref_kind" IS NULL AND "messages"."ref_id" IS NULL));
