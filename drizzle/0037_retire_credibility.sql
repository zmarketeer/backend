-- درجة المصداقية is retired: the number was seeded, never computed, and a score nobody derives is a
-- claim the platform cannot stand behind. The column stays (old audit snapshots name it, and a column
-- can be dropped once nothing reads it), but every stored value goes, and nothing writes it forward.
--
-- The tier bands lose their credibility floor in the same migration: after this a tier is campaigns,
-- followers and engagement, and nothing else.
UPDATE "influencers" SET "credibility_score" = NULL WHERE "credibility_score" IS NOT NULL;
--> statement-breakpoint
-- The per-account rating is the same word with no producer: nothing in this codebase writes it, and the
-- only read was a field on the influencer's own account list. It goes with the rest.
UPDATE "influencer_accounts" SET "credibility_score" = NULL WHERE "credibility_score" IS NOT NULL;
--> statement-breakpoint
-- The stored tier goes the same way. الفئة is now derived from the bands at read time, so a hand-set
-- label beside it would be a second way to set the same word, and the two could disagree.
UPDATE "influencers" SET "tier" = NULL WHERE "tier" IS NOT NULL;
--> statement-breakpoint
UPDATE "platform_settings"
SET "value" = (
  SELECT jsonb_agg(
    jsonb_build_object(
      'name', tier->>'name',
      'minFollowers', tier->'minFollowers',
      'minEngagementRate', tier->'minEngagementRate'
    )
    ORDER BY tier->>'name'
  )
  FROM jsonb_array_elements("value") AS tier
)
WHERE "key" = 'tiers';
