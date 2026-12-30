-- The column could not say whether anybody had decided.
--
-- `users.permissions = '{}'` is written by two different acts: an admin who revokes every code from an account,
-- and an account that was never granted one. The same value, two meanings, and no reader can separate them. The
-- backfill in 0141 works around it by filling only the seed accounts' rows - a guard that is correct today and
-- stops being correct the moment a real person's list is emptied on purpose.
--
-- Null means nobody has decided: the array came from a role default, a seed or a migration. Any value means a
-- person recorded a decision, even when the decision was "nothing". Additive and safe to run twice.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "permissions_set_at" timestamp with time zone;
