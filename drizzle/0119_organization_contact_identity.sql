-- The organisation's own contact and identity: a phone, a tax number, a country and a city.
--
-- The console's organisation page prints all four at the top, in «تفاصيل المؤسسة والتواصل» and again in
-- «البيانات الضريبية والفوترة», and the row had none of them: the only country the platform recorded was
-- a branch's, so an organisation with no branches had no country anywhere, and the tax number an accountant
-- reads was not a column at all.
--
-- All four are nullable and stay nullable. Empty is the honest answer for an organisation nobody has asked
-- yet, and a screen says so rather than the API inventing a city from its branches. The country is the same
-- two-letter code and the same reference as a branch's, because it is the same list of countries: a second
-- vocabulary for the same fact would drift from the first.
--
-- Guarded like every migration since 0074.

DO $$
BEGIN
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE NOTICE 'organizations is absent, so its contact and identity columns are not added here';
    RETURN;
  END IF;

  ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "phone" text;
  ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "tax_number" text;
  ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "country_code" varchar(2);
  ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "city" text;

  -- The reference only when the country list is here: a column that cannot point at a country is still a
  -- column worth having, and a migration that refuses to run because of an absent reference is worse.
  IF to_regclass('public.countries') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_country_code_fk') THEN
    ALTER TABLE "organizations"
      ADD CONSTRAINT "organizations_country_code_fk" FOREIGN KEY ("country_code") REFERENCES "countries"("code");
  END IF;
END $$;
