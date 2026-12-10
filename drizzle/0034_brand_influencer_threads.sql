-- An agreement opens the thread between the brand and the influencer: the invitation is accepted (or
-- the brand approves the price she asked for), and from that moment the two of them have something to
-- say to each other. Every invitation that already reached an agreement predates that rule, so the
-- threads it would have opened are created here.
--
-- One row per pair, not per agreement: a brand and an influencer who worked together twice keep the
-- single thread they would have had if both acceptances had happened after this change. The partial
-- unique index on (brand_id, influencer_id) is what holds that, so re-running this changes nothing.
INSERT INTO conversations (kind, brand_id, influencer_id, created_by_user_id)
SELECT DISTINCT ON (c.brand_id, i.influencer_id)
  'BRAND_INFLUENCER',
  c.brand_id,
  i.influencer_id,
  inf.user_id
FROM invitations i
JOIN campaigns c ON c.id = i.campaign_id
LEFT JOIN influencers inf ON inf.id = i.influencer_id
WHERE i.status IN ('ACCEPTED', 'COMPLETED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED')
ORDER BY c.brand_id, i.influencer_id, i.created_at
ON CONFLICT DO NOTHING;
