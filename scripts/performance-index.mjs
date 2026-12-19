#!/usr/bin/env node
/**
 * A dry run of the influencer performance index («مؤشر الأداء»), for Ahmed to look at the numbers.
 *
 * Nothing here writes anything: no column, no table, no cached value, no API field. It reads what the platform
 * already holds, scores it with a formula whose weights are the one object below, and prints a table. The point
 * is that he can argue with a weight instead of with a number, so every component is shown beside the total and
 * every input that was missing is named rather than counted as a zero.
 *
 * What it does NOT score, because we do not hold it: audience authenticity and audience location. A formula that
 * silently treats "we never measured it" as "bad" is the thing that makes a score untrustworthy.
 *
 * Usage: DATABASE_URL=... node scripts/performance-index.mjs [--top 15] [--json]
 */
import { Client } from 'pg';
import { pathToFileURL } from 'node:url';

/** Every weight in one place. Change a number here and the whole table moves. */
export const WEIGHTS = {
  reach: 0.25, // followers
  engagement: 0.3, // engagement rate on her accounts
  views: 0.2, // 30-day average views against her followers
  rating: 0.15, // what brands scored her
  delivery: 0.1, // approved coverages behind her
};

/** What counts as full marks for each component. A cap, not a target: above it the score stops rising. */
export const FULL_MARKS = {
  // Three million, not one: at a one-million cap nine of the top fifteen in the demo data all scored a flat
  // 100 for reach, which is a component that stops discriminating exactly where a brand is choosing between
  // big accounts. This is a calibration knob, not a rule - raise or lower it and the ordering below it moves.
  followers: 3_000_000,
  engagementRate: 10, // percent, as the column stores it
  viewsPerFollower: 1, // an average post seen by as many people as she has followers
  rating: 5,
  deliveries: 5,
};

const clamp01 = (value) => Math.max(0, Math.min(1, value));

/** A log scale for reach: 10k and 1M are not a hundredfold difference in usefulness. */
const reachScore = (followers) =>
  followers === null || followers === undefined || followers <= 0
    ? null
    : clamp01(Math.log10(followers + 1) / Math.log10(FULL_MARKS.followers + 1)) * 100;

export const score = (row) => {
  const components = {
    reach: reachScore(row.followers),
    engagement:
      row.engagementRate === null || row.engagementRate === undefined
        ? null
        : clamp01(Number(row.engagementRate) / FULL_MARKS.engagementRate) * 100,
    views:
      row.avgViews === null || row.avgViews === undefined || !row.followers
        ? null
        : clamp01(Number(row.avgViews) / row.followers / FULL_MARKS.viewsPerFollower) * 100,
    rating:
      row.brandRating === null || row.brandRating === undefined
        ? null
        : clamp01(row.brandRating / FULL_MARKS.rating) * 100,
    delivery:
      row.completedCoverages === null || row.completedCoverages === undefined
        ? null
        : clamp01(row.completedCoverages / FULL_MARKS.deliveries) * 100,
  };

  // Missing inputs are excluded and the remaining weights renormalised, and the coverage is reported so a row
  // built on half its inputs cannot look like a row built on all of them.
  let weightPresent = 0;
  let total = 0;
  for (const [key, weight] of Object.entries(WEIGHTS)) {
    const value = components[key];
    if (value === null) continue;
    weightPresent += weight;
    total += weight * value;
  }
  const missing = Object.keys(WEIGHTS).filter((key) => components[key] === null);
  return {
    components,
    missing,
    coverage: weightPresent,
    // No component at all is not a score of zero; it is no score.
    total: weightPresent === 0 ? null : total / weightPresent,
  };
};

const QUERY = `
with accounts as (
  select influencer_id,
         sum(followers)::int as followers,
         avg(engagement_rate) as engagement_rate
  from influencer_accounts
  where status = 'VERIFIED'
  group by influencer_id
), views as (
  select ia.influencer_id, avg(ms.avg_views) as avg_views
  from metric_snapshots ms
  join influencer_accounts ia on ia.id = ms.account_id
  where ms.day >= current_date - interval '30 days' and ms.avg_views is not null
  group by ia.influencer_id
), ratings as (
  select influencer_id, avg(score) as brand_rating, count(*)::int as rating_count
  from influencer_ratings group by influencer_id
), delivered as (
  select i.influencer_id, count(*)::int as completed_coverages
  from coverages c join invitations i on i.id = c.invitation_id
  where c.status = 'APPROVED'
  group by i.influencer_id
)
select p.id,
       p.display_name,
       a.followers,
       a.engagement_rate as "engagementRate",
       v.avg_views as "avgViews",
       r.brand_rating as "brandRating",
       coalesce(r.rating_count, 0) as "ratingCount",
       coalesce(d.completed_coverages, 0) as "completedCoverages",
       (a.influencer_id is null) as "noAccounts"
from influencers p
left join accounts a on a.influencer_id = p.id
left join views v on v.influencer_id = p.id
left join ratings r on r.influencer_id = p.id
left join delivered d on d.influencer_id = p.id
where p.is_visible = true
`;

const main = async () => {
  const args = process.argv.slice(2);
  const topIndex = args.indexOf('--top');
  const top = topIndex === -1 ? 15 : Number(args[topIndex + 1]);
  const asJson = args.includes('--json');

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  let rows;
  try {
    ({ rows } = await client.query(QUERY));
  } finally {
    await client.end();
  }

  const scored = rows
    .map((row) => ({ ...row, ...score(row) }))
    // A row with no score at all is listed last rather than dropped: an influencer with no data is a fact the
    // index has to show, not a person who does not exist.
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1));

  if (asJson) {
    console.log(JSON.stringify({ weights: WEIGHTS, fullMarks: FULL_MARKS, rows: scored.slice(0, top) }, null, 2));
    return;
  }

  const fmt = (value, digits = 1) => (value === null || value === undefined ? '—' : Number(value).toFixed(digits));
  const header = ['#', 'influencer', 'followers', 'eng %', 'views', 'rating', 'deliv', 'reach', 'eng', 'views', 'rating', 'deliv', 'TOTAL', 'covers', 'missing'];
  console.log(header.join('\t'));
  scored.slice(0, top).forEach((row, index) => {
    console.log(
      [
        index + 1,
        row.display_name,
        row.followers ?? '—',
        row.engagementRate === null || row.engagementRate === undefined ? '—' : (row.engagementRate * 100).toFixed(2),
        row.avgViews === null || row.avgViews === undefined ? '—' : Math.round(row.avgViews),
        fmt(row.brandRating, 2),
        row.completedCoverages ?? 0,
        fmt(row.components.reach),
        fmt(row.components.engagement),
        fmt(row.components.views),
        fmt(row.components.rating),
        fmt(row.components.delivery),
        fmt(row.total),
        `${Math.round(row.coverage * 100)}%`,
        row.missing.length === 0 ? '-' : row.missing.join(','),
      ].join('\t'),
    );
  });

  const scoredCount = scored.filter((row) => row.total !== null).length;
  const partial = scored.filter((row) => row.total !== null && row.missing.length > 0).length;
  const unscored = scored.length - scoredCount;
  console.log(
    `\n${scored.length} visible influencers: ${scoredCount} scored (${partial} of them on partial data), ${unscored} with no data at all.`,
  );
  console.log(`weights: ${Object.entries(WEIGHTS).map(([k, v]) => `${k} ${v}`).join(', ')}`);
};

// Only when run as a program: imported from a test, this file is a formula and nothing else.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
