-- The console's audit screen draws an IP column and a critical-alerts tile, and there was nothing to source
-- either from: the address was never captured, and severity is derived rather than stored.
--
-- This adds the one column. It is NULLABLE and has no default, because every row written before today was
-- written without an address and there is nothing to backfill from: the request was served and the fact was
-- not kept. A null is drawn as "not recorded", which is true; inventing an address for those rows would put
-- a guess in the one table that must not contain one.
--
-- ip_source travels with the address because the address alone is an unlabelled claim: cf-connecting-ip and
-- x-forwarded-for are ordinary headers, so unless the origin refuses traffic that did not come through
-- Cloudflare, anyone reaching it directly can put anything in them. The row records which of the three it
-- came from - CF_HEADER, FORWARDED, SOCKET - and a reader can weigh it. Only SOCKET cannot be set by the
-- caller, and behind Coolify's proxy it is the proxy.
--
-- Severity is NOT added here. It is computed from `action` at read time (src/modules/platform/audit-severity.ts),
-- so a classification that improves improves the whole trail rather than only the rows written afterwards.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.
DO $$
BEGIN
  IF to_regclass('public.audit_events') IS NULL THEN
    RAISE NOTICE 'audit_events is absent, so no ip_address column is added here';
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'audit_events' AND column_name = 'ip_source'
  ) THEN
    ALTER TABLE audit_events ADD COLUMN ip_address text;
    ALTER TABLE audit_events ADD COLUMN ip_source text;
    RAISE NOTICE 'audit_events.ip_address and ip_source added; every existing row keeps a null address because it was never recorded';
  END IF;
END $$;
