-- What the platform says about an account, and the two series columns beside the followers they move with
-- (WORK.md items 33-34).
--
-- Every column here is nullable, and null means **not read**. That is the whole design: a follower count of zero is a
-- fact about an account, and an account nobody has read is the absence of a fact. Rendering the second as the first
-- is the same lie as the drift this table already carried once, only quieter.
--
--   following, posts_count   the counts a profile carries beside followers
--   account_bio              an empty string is a bio the platform answered with nothing; null is one nobody read
--   is_verified              false is "the platform answered and it is not verified" - ours to assert;
--                            null is "nobody asked" - which is not, so a screen says nothing about verification
--   is_visible               whether the platform shows the account at all
--   average_views            the account's own average, not a number derived from its posts
--   facts_read_at            when those facts were last read. Null on a row no read has touched, which is what makes
--                            the nulls above distinguishable from "the platform said nothing"
--
-- They sit on the account rather than on the person because a badge belongs to an account: one influencer can hold
-- several, and the badge differs between them. The person's own bio and isVerified are left exactly where they are -
-- moving them would create two rows that disagree about one fact, and these are not the same fact.
--
-- metric_snapshots takes following and posts_count for the same reason the follower series lives there: a count that
-- moves over time belongs beside the numbers it moved with, not in a second table.
--
-- Guarded like every migration since 0074, and numbered 0111 because 0110 is the coverage archive.

DO $$
BEGIN
  IF to_regclass('public.influencer_accounts') IS NULL THEN
    RAISE NOTICE 'influencer_accounts is absent, so no account facts are added here';
    RETURN;
  END IF;

  ALTER TABLE "influencer_accounts" ADD COLUMN IF NOT EXISTS "following" integer;
  ALTER TABLE "influencer_accounts" ADD COLUMN IF NOT EXISTS "posts_count" integer;
  ALTER TABLE "influencer_accounts" ADD COLUMN IF NOT EXISTS "account_bio" text;
  ALTER TABLE "influencer_accounts" ADD COLUMN IF NOT EXISTS "is_verified" boolean;
  ALTER TABLE "influencer_accounts" ADD COLUMN IF NOT EXISTS "is_visible" boolean;
  ALTER TABLE "influencer_accounts" ADD COLUMN IF NOT EXISTS "average_views" integer;
  ALTER TABLE "influencer_accounts" ADD COLUMN IF NOT EXISTS "facts_read_at" timestamp with time zone;
END $$;

--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.metric_snapshots') IS NULL THEN
    RAISE NOTICE 'metric_snapshots is absent, so no series columns are added here';
    RETURN;
  END IF;

  ALTER TABLE "metric_snapshots" ADD COLUMN IF NOT EXISTS "following" integer;
  ALTER TABLE "metric_snapshots" ADD COLUMN IF NOT EXISTS "posts_count" integer;
END $$;
