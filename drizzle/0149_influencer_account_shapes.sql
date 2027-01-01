-- The demo accounts publish the shapes the discovery rail draws.
--
-- The rail filters content type *inside* a platform and its chips are the portal's list: Instagram
-- ستوري/منشورات/ريلز, Facebook منشورات/ريلز, TikTok ستوري/منشورات, Snapchat ستوري, X منشورات, YouTube فيديو.
-- The seed spoke the older three-shape vocabulary, so on the served build three chips answered 0 while the
-- accounts were there: TikTok ستوري 0 of 50, Facebook ريلز 0 of 44, YouTube فيديو 0 of 52 (29 Dec 2026).
--
-- The seed is fixed for fresh databases; this is the rows already written. Every old shape is translated to the
-- shape that platform's rail draws, never dropped: a shape that disappears leaves an account no chip can reach,
-- which is the same defect from the other side.
--
--   Facebook STORY -> POST   (the rail draws منشورات and ريلز for Facebook, and a page's story is a post there)
--   TikTok REEL    -> POST   (the rail draws ستوري and منشورات for TikTok)
--   Snapchat POST  -> STORY  (the rail draws ستوري only for Snapchat)
--   YouTube REEL   -> VIDEO  (a channel publishes video; the rail's YouTube chip is فيديو)
--   YouTube POST   -> VIDEO
--
-- What a translation cannot do is give a platform a shape its old data never carried: the old Facebook list had no
-- reels and the old TikTok one no stories, so ريلز on Facebook and ستوري on TikTok answer nobody after this. That
-- is left visible rather than fixed by inventing a row - the seed creates those accounts, so a fresh database has
-- no empty chip, and an account claiming a shape it never published would be a false claim about a person.
--
-- One DO block rather than two statements, so the whole backfill is one transaction and so a test can replay the
-- file the way the test database runs it: as a single statement. Idempotent either way - a shape already in the
-- platform's list is carried through unchanged, so a second run rewrites nothing.
DO $$
DECLARE
  stranded record;
  defaulted integer := 0;
  defaulted_ids text := '';
BEGIN
  UPDATE "influencer_accounts" AS a
  SET "formats" = to_jsonb(mapped.formats)
  FROM (
    SELECT translated.id, COALESCE(array_agg(DISTINCT translated.shape), '{}'::text[]) AS formats
    FROM (
      SELECT src.id,
             CASE
               WHEN src.platform = 'FACEBOOK' AND shape = 'STORY' THEN 'POST'
               WHEN src.platform = 'TIKTOK' AND shape = 'REEL' THEN 'POST'
               WHEN src.platform = 'SNAPCHAT' AND shape = 'POST' THEN 'STORY'
               WHEN src.platform = 'YOUTUBE' AND shape IN ('REEL', 'POST') THEN 'VIDEO'
               ELSE shape
             END AS shape
      FROM "influencer_accounts" AS src
      CROSS JOIN LATERAL jsonb_array_elements_text(src.formats) AS shape
    ) AS translated
    GROUP BY translated.id
  ) AS mapped
  WHERE a.id = mapped.id
    AND a.formats IS DISTINCT FROM to_jsonb(mapped.formats);

  -- A row that arrives with nothing - an empty list, or a null one - would be an account no chip can reach, which
  -- is the failure this backfill exists to remove. It gets the shape the rail would reach for first on that
  -- platform and the run names it, rather than stopping: a defaulted row is at least in front of brands, and an
  -- aborted deploy leaves her unreachable and blocks everything else that ships with it.
  FOR stranded IN
    SELECT id, platform FROM "influencer_accounts"
    WHERE formats IS NULL OR jsonb_array_length(formats) = 0
    ORDER BY id
  LOOP
    UPDATE "influencer_accounts"
    SET "formats" = to_jsonb(ARRAY[
      CASE
        WHEN stranded.platform = 'YOUTUBE' THEN 'VIDEO'
        WHEN stranded.platform = 'SNAPCHAT' THEN 'STORY'
        ELSE 'POST'
      END
    ])
    WHERE id = stranded.id;
    defaulted := defaulted + 1;
    defaulted_ids := defaulted_ids || CASE WHEN defaulted_ids = '' THEN '' ELSE ', ' END || stranded.id::text;
  END LOOP;

  IF defaulted > 0 THEN
    RAISE NOTICE 'shape backfill defaulted % influencer account(s) that arrived with no shape: %', defaulted, defaulted_ids;
  END IF;

END $$;
