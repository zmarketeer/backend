-- A browser is a device, and its subscription carries two keys.
--
-- Both statements are guarded, because the journal is not evidence about the database: on 2026-12-15 an
-- unguarded ALTER on a table the journal said existed raised 42P01 on production, the migrator stopped the
-- container, and the platform answered 503 for 45 minutes. So the type and the table are touched only when
-- they are actually there, and each statement is safe to run on a database that already has it.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'device_platform' AND n.nspname = 'public'
  ) THEN
    ALTER TYPE "public"."device_platform" ADD VALUE IF NOT EXISTS 'WEB';
  END IF;

  IF to_regclass('public.device_tokens') IS NOT NULL THEN
    ALTER TABLE "device_tokens" ADD COLUMN IF NOT EXISTS "p256dh" text;
    ALTER TABLE "device_tokens" ADD COLUMN IF NOT EXISTS "auth" text;
  END IF;
END $$;
