-- The last four characters of a provider credential, so a screen can say which key a row holds.
--
-- The secret itself is sealed and never leaves the database in the clear. What an operator needs is narrower:
-- enough to tell two keys apart when one of them starts failing - "the one ending 9f2c" - and nothing that
-- would let anyone reconstruct the key. Four characters of a 32-plus character secret is that, and only that.
--
-- Null on every row written before the column existed, because the sealed value cannot be opened at migration
-- time without the sealing key, and a migration that needed one could not run on a restored database.
--
-- Guarded like every migration since 0074.

DO $$
BEGIN
  IF to_regclass('public.scraping_accounts') IS NULL THEN
    RAISE NOTICE 'scraping_accounts is absent, so its secret tail is not added here';
    RETURN;
  END IF;

  ALTER TABLE "scraping_accounts" ADD COLUMN IF NOT EXISTS "secret_tail" text;
END $$;
