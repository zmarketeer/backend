-- What each subscription can actually answer, and what it cannot.
--
-- A host is not a capability set. One of them returns a search hit list with a follower count written as
-- prose and no post count or engagement at all; another carries the profile and the posts. Sending an
-- engagement request to the first one spends a request of a free tier on an answer that is useless, and on
-- a plan with twenty requests a month that is the whole feature broken.
--
-- NULL means the subscription has not declared: it is asked for everything, which is the truth about every
-- row written before this column existed. An empty array means it declared that it fills nothing, which is
-- a different statement and a deliberate one. Once a row declares a set, the pool holds it to that set.
DO $$
BEGIN
  IF to_regclass('public.scraping_accounts') IS NULL THEN
    RETURN;
  END IF;
  ALTER TABLE "scraping_accounts" ADD COLUMN IF NOT EXISTS "capabilities" text[];
END $$;
