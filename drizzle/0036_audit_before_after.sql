-- The audit row carries what changed, not only that something did.
--
-- "Who changed this, when, and from what to what" is the question the table exists to answer, and the
-- last half of it was living in a jsonb `metadata` each writer shaped for itself. Two columns make the
-- before and after the same shape whichever action wrote the row, so a detail screen can read them
-- without knowing which writer produced them.
ALTER TABLE "audit_events" ADD COLUMN IF NOT EXISTS "from_value" jsonb;
--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN IF NOT EXISTS "to_value" jsonb;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_events_subject_idx" ON "audit_events" USING btree ("subject_kind","subject_id","created_at");
