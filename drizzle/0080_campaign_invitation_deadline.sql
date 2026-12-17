-- The last day an invitation to this campaign can be accepted.
--
-- Nullable on purpose: every campaign written before the field existed has no deadline, and backfilling one
-- would expire invitations nobody was ever told about. When it is set, acceptance is refused from the day
-- after it, computed from this date and the clock rather than written by a background job.
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "invitation_deadline" date;
