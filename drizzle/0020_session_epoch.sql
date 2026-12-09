ALTER TABLE "users" ADD COLUMN "session_epoch" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- A password change has to end the sessions that existed before it, or a stolen refresh token survives
-- the rotation that was meant to kill it. The write lives in the database rather than in the service so
-- it covers every way a password gets set: the API, a seed, and the hand-run SQL an operator uses to
-- rotate a compromised account.
CREATE OR REPLACE FUNCTION end_sessions_on_password_change() RETURNS trigger AS $$
BEGIN
  IF NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    NEW.session_epoch := OLD.session_epoch + 1;
    UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = NEW.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER users_password_change_ends_sessions
  BEFORE UPDATE ON "users"
  FOR EACH ROW
  EXECUTE FUNCTION end_sessions_on_password_change();
