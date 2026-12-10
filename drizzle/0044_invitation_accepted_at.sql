-- When the agreement happened, for the screens that have to say it. Nullable and left null for rows
-- that completed before this column existed: a backfilled date would be a guess dressed as a record.
ALTER TABLE "invitations" ADD COLUMN "accepted_at" timestamp with time zone;
