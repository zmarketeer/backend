-- Two columns the portal's organisation tab prints and the profile endpoint now writes: the commercial
-- registry number and the logo. Additive only, so the container still serving during the swap keeps
-- working: it selects the columns it declares and never these.
--
-- The logo is a storage key, never a URL. The object is private, so a screen asks the API for a signed
-- link per request and the row never carries one that expires. 0124 dropped `brands.logo_url` because
-- nothing wrote it and nothing read it; this column is the opposite on both counts, and it sits on the
-- organisation because the logo is the organisation's, not a branch's.
DO $$
BEGIN
  IF to_regclass('public.organizations') IS NOT NULL THEN
    ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "registry_number" text;
    ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "logo_key" text;
  END IF;
END $$;
