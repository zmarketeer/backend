-- The threads the backfill opened carry the migration's own clock, so a brand's list would draw them
-- above conversations people actually had. They belong where the relationship began: the invitation
-- that started it.
--
-- The guards are what make it idempotent, in both directions. A thread that has since had a real
-- message keeps its place, because last_message_at is no longer null. A thread already dated from its
-- invitation is no longer newer than that date, so a second run finds nothing to move. And a thread a
-- brand opened before the invitation is older than the date and is left where it was.
UPDATE conversations c
SET created_at = d.first_invitation_at
FROM (
  SELECT cp.brand_id, i.influencer_id, min(i.created_at) AS first_invitation_at
  FROM invitations i
  JOIN campaigns cp ON cp.id = i.campaign_id
  WHERE i.status IN ('ACCEPTED', 'COMPLETED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED')
  GROUP BY cp.brand_id, i.influencer_id
) d
WHERE c.kind = 'BRAND_INFLUENCER'
  AND c.brand_id = d.brand_id
  AND c.influencer_id = d.influencer_id
  AND c.last_message_at IS NULL
  AND c.created_at > d.first_invitation_at;
