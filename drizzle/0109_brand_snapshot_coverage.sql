-- Which accounts a brand snapshot measured, so two snapshots can only be compared like for like.
--
-- A snapshot stores a follower total. The console's growth block is the difference between a campaign's BEFORE
-- total and its AFTER total, and nothing in either row says what was added up. So the day a second platform
-- becomes readable - a new provider registers, an account is added to the organization - the AFTER total carries
-- an audience the BEFORE total never saw, and the difference reads as growth when neither account gained a
-- follower. A number that moves because our coverage moved is the same lie as an invented drift, only harder to
-- see, because every figure in it is real.
--
-- The column is the set of `organization_accounts` ids that answered. Two snapshots are comparable only when
-- their sets are equal; where they differ the read reports no comparison and says why, which is the honest
-- answer to "did the audience grow" when the question was asked of two different audiences.
--
-- NULL on rows written before this column: their coverage is not recorded and cannot be reconstructed, because
-- the accounts that answered were never written down. A pair with no recorded coverage is not compared - the
-- read reports it rather than guessing that it is the same set.
--
-- Guarded like every migration since 0074.

DO $$
BEGIN
  IF to_regclass('public.brand_snapshots') IS NULL THEN
    RAISE NOTICE 'brand_snapshots is absent, so no coverage is added here';
    RETURN;
  END IF;

  ALTER TABLE "brand_snapshots" ADD COLUMN IF NOT EXISTS "account_ids" uuid[];
END $$;
