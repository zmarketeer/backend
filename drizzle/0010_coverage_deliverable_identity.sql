ALTER TABLE "coverages" ADD COLUMN "deliverable_key" text NOT NULL DEFAULT '';--> statement-breakpoint
-- Every row written before the identity existed belongs to the deliverable its own platform and format
-- name, which is the key the service writes when the influencer does not name one. The default exists
-- only so the column can be added to a populated table, and is dropped again below: nothing should be
-- able to write a row without a key.
UPDATE "coverages" SET "deliverable_key" = "platform"::text || ':' || "format" WHERE "deliverable_key" = '';--> statement-breakpoint
ALTER TABLE "coverages" ALTER COLUMN "deliverable_key" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "coverages" ADD COLUMN "supersedes_id" uuid;--> statement-breakpoint
ALTER TABLE "coverages" ADD CONSTRAINT "coverages_supersedes_id_coverages_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."coverages"("id") ON DELETE no action ON UPDATE no action;
