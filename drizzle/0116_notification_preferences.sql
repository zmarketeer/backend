-- The console's notification matrix, made real: a stored per-event, per-channel gate the emitter honours.
--
-- The screen draws a switch for every event × channel. Until now nothing read one, so every switch recorded an
-- intention and changed nothing - the same lie as a matrix that is not there, in a slower form.
--
-- Keyed by (event_code, channel) rather than by category: the screen offers per-event control, and the journal's
-- eight categories are coarser than the screen (دعوة جديدة and قبول أو رفض طلب are both `invitations`). A store
-- that cannot name an event cannot honour a switch that names one.
--
-- The rows are seeded from the same list the read route serves, so a missing row is never a third state: the
-- route answers every pair, and a pair with no row answers its shipped default.
--
-- Guarded like every migration since 0074.

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE NOTICE 'users is absent, so notification_preferences is not created here';
    RETURN;
  END IF;

  CREATE TABLE IF NOT EXISTS "notification_preferences" (
    "event_code" text NOT NULL,
    "channel" text NOT NULL CHECK ("channel" IN ('journal', 'push', 'email')),
    "enabled" boolean NOT NULL,
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("event_code", "channel")
  );
END $$;
