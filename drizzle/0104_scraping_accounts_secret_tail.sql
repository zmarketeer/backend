-- The last four characters of a sealed credential, kept beside it so two keys of one provider can be told apart.
--
-- The accounts screen shows one row per account at a metered provider, and until now every row at Apify read
-- the same: a label, a plan, and no way to see which key a call actually spent. An operator rotating a key had
-- nothing on screen to confirm the row they edited was the row that stopped answering, and the frame draws the
-- answer as `rapid_***8a9f`.
--
-- Only the tail is kept, and it is written at the moment the secret is sealed rather than derived later: the
-- sealed value is never opened to draw a screen, so the four characters have to be stored. Four is the whole
-- of it - not a prefix, not a length, not a hash that could be attacked offline against a short token.
--
-- Rows written before this column existed have no tail and cannot be given one without opening their secret,
-- which a migration must not do. They read as `NOT_RECORDED` and say so, which is a different thing from a
-- credential that will not open, and the screen needs both states to mean what they say.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.

DO $$
BEGIN
  IF to_regclass('public.scraping_accounts') IS NULL THEN
    RAISE NOTICE 'scraping_accounts is absent, so no secret tail is added here';
    RETURN;
  END IF;

  ALTER TABLE "scraping_accounts" ADD COLUMN IF NOT EXISTS "secret_tail" text;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'scraping_accounts_secret_tail_ck') THEN
    ALTER TABLE "scraping_accounts"
      ADD CONSTRAINT "scraping_accounts_secret_tail_ck"
      CHECK ("secret_tail" IS NULL OR length("secret_tail") = 4);
  END IF;
END $$;
