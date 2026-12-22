-- What an archived coverage keeps, and the three facts that decide whether it can still be read (WORK.md items 26-31).
--
-- A coverage is her claim that the work was published, with a link. The link can die: the post is deleted, the
-- account is removed, the platform changes its URLs. When it does, the campaign's evidence dies with it unless
-- the platform's own words were copied somewhere first. That copy is the archive, and these columns are what it
-- is made of.
--
--   archived_snapshot      the post as the platform published it: caption, hashtags, mentions, links, media,
--                          and the two times. JSON because it is one document read as a whole, never queried
--                          field by field, and its shape belongs to the contract that produced it.
--   archived_at            when that copy was taken. Its presence is what makes the snapshot write-once: a row
--                          with a snapshot is never rewritten, because a second copy taken later would describe
--                          a post that may already have changed.
--   media_archive_status   NOT_ARCHIVED, ARCHIVED or FAILED. Three states because a retry needs to tell "nobody
--                          has tried" from "it failed and is worth another attempt" - and because a failed
--                          archive must not stop the numbers from being read, so it cannot be an exception.
--   archive_attempted_at   when the archive last tried, whether it worked or not, and archive_note why it did not.
--                          A status on its own cannot pace a retry: FAILED with no attempt time is retried on every
--                          sweep forever, and a retry is a metered call.
--   is_deleted_on_platform a deletion the platform confirmed (a 404), not a suspicion: a rate limit or a 5xx is
--                          not a deletion and must never set this.
--   deleted_detected_at    when that confirmation arrived, so a screen can say when it happened rather than only
--                          that it did.
--   platform_post_id       the platform's own id for the post, when the provider reports one. It is what makes a
--                          second reading of the same post cheap, and what a deletion check can ask about without
--                          re-parsing a URL.
--   shares, saves          the two counters the engagement contract carries and the table never had.
--
-- The archive is additive on purpose: nothing here replaces what is already stored, and a row with no snapshot
-- is a row nobody has archived yet rather than a row whose archive was lost.
--
-- Guarded like every migration since 0074, and numbered 0110 because 0109 is the brand snapshot coverage on main.

DO $$
BEGIN
  IF to_regclass('public.coverages') IS NULL THEN
    RAISE NOTICE 'coverages is absent, so no archive columns are added here';
    RETURN;
  END IF;

  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "archived_snapshot" jsonb;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "archived_at" timestamp with time zone;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "media_archive_status" text NOT NULL DEFAULT 'NOT_ARCHIVED';
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "archive_attempted_at" timestamp with time zone;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "archive_note" text;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "is_deleted_on_platform" boolean NOT NULL DEFAULT false;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "deleted_detected_at" timestamp with time zone;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "platform_post_id" text;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "shares" integer;
  ALTER TABLE "coverages" ADD COLUMN IF NOT EXISTS "saves" integer;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coverages_media_archive_status_ck') THEN
    ALTER TABLE "coverages"
      ADD CONSTRAINT "coverages_media_archive_status_ck"
      CHECK ("media_archive_status" in ('NOT_ARCHIVED', 'ARCHIVED', 'FAILED'));
  END IF;
END $$;
