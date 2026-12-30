import { ForbiddenException, Inject, Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { and, asc, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { accountFactsOf, verificationState } from './account-facts.js';
import { dateKeyInOperatingZone, operatingDayAgo } from '../../common/local-day.js';
import { publishedTermsVersion } from '../../common/published-terms.js';
import { seriesSourceOf } from '../../common/series-source.js';
import { DB, schema, type Db } from '../../db/db.js';
import { CategoriesService } from '../platform/categories.service.js';
import { bandsForPlatform, DEFAULT_BAND_PLATFORM, SettingsService } from '../platform/settings.service.js';
import { DISCOVERY_SORTS } from '../platform/settings-shapes.js';
import { compileFilter, compilePlatformFilters, filterNodeSchema, platformFilterSchema, PLATFORMS, selectedPlatforms, withoutPlatform } from './filters.js';
import { licenceOfKey, photoOfKey, StorageService } from '../storage/storage.service.js';
import { tierForBands } from './tier.js';
import { linearForecast } from './forecast.js';

export const searchSchema = z.object({
  /**
   * The typed search, not a filter: any part of the display name, the handle on a verified account, or
   * a category's code or title, case-insensitively.
   */
  q: z.string().trim().max(120).optional(),
  filter: filterNodeSchema.optional(),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
  sort: z.enum(DISCOVERY_SORTS).default('RECOMMENDED'),
  /**
   * Per-platform brackets, one entry per platform the brand is filtering inside. Additive to the filter tree
   * rather than part of it: the tree is a boolean expression over one row, and these are about the accounts on
   * that row, so folding them in would have meant a new node type for something the frame draws as a list.
   */
  platformFilters: z.array(platformFilterSchema).max(PLATFORMS.length).optional(),
});
export type SearchInput = z.infer<typeof searchSchema>;

/** The rail asks with the same filter and the same name search as the list it narrows, and nothing else. */
export const facetsSchema = searchSchema.pick({ q: true, filter: true, platformFilters: true });
export type FacetsInput = z.infer<typeof facetsSchema>;

const OUTER_ID = sql.raw('influencers.id');

/** The influencer has a verified account on this platform: the rail's own condition, as a predicate. */
const platformAccountExists = (platform: string) =>
  sql`exists (select 1 from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED' and a.platform::text = ${platform})`;

/**
 * The gate every advertiser-facing read passes. A profile an influencer created herself is PENDING
 * until an operator approves it, and a hidden profile is one the platform has taken out of discovery;
 * neither may appear in a brand's search, profile, channels or invite list.
 */
/**
 * What a typed query reaches.
 *
 * The drawing's box says it searches «مبدعين، @حسابات، أو مجالات» - people, handles and fields - and this
 * route only ever read the display name. So a handle copied out of a conversation found nobody, and a
 * category word found nobody, on the screen where either is the first thing a brand types. An empty list
 * reads as a broken screen, not as a narrow search.
 *
 * Three things it deliberately does not do. It does not read a PENDING handle: a handle she typed and
 * nobody checked is not a fact about her yet, the same rule that keeps PENDING rows off every other
 * advertiser-facing read. It drops a leading `@`, because the handle is stored without one and the
 * placeholder invites the @. And it matches a category through its row, so a brand can type the Arabic
 * title it reads on screen rather than the wire code underneath it.
 *
 * Shared by the list and the rail's counts, so a search cannot narrow the list while the numbers beside
 * it still describe the whole set.
 */
const namedSearch = (q: string) => {
  const pattern = `%${escapeLike(q.replace(/^@+/, ''))}%`;
  return sql`(
    ${schema.influencers.displayName} ilike ${pattern}
    or exists (
      select 1 from ${schema.influencerAccounts} as account
      where account.influencer_id = ${schema.influencers.id}
        and account.status = 'VERIFIED'
        and account.handle ilike ${pattern}
    )
    or exists (
      select 1
      from jsonb_array_elements_text(${schema.influencers.categories}) as carried(code)
      where carried.code ilike ${pattern}
         or exists (
           select 1 from ${schema.categories} as category
           where category.code = carried.code
             and (category.title_ar ilike ${pattern} or category.title_en ilike ${pattern})
         )
    )
  )`;
};

const discoverable = sql`${schema.influencers.approvalStatus} = 'APPROVED' and ${schema.influencers.isVisible}`;

/**
 * The orders discovery can be read in.
 *
 * درجة المصداقية used to be the default order and the number behind it was seeded, never computed, so
 * the list was sorted by a claim the platform could not stand behind. The default is now what the
 * platform can actually show: the verified and licensed people first, then by reach, and a stable
 * tie-break so a page boundary never repeats or skips a person. The two explicit orders a brand asks
 * for by name are here as well.
 */
const SORTS = {
  RECOMMENDED: () => sql`${schema.influencers.isVerified} desc,
    (${schema.influencers.licenseStatus} = 'VERIFIED') desc,
    (select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED') desc,
    ${schema.influencers.createdAt} desc`,
  FOLLOWERS: () => sql`(select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED') desc`,
  ENGAGEMENT: () => sql`(select coalesce(max(a.engagement_rate), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED') desc`,
  // الأكثر حملات مكتملة
  //
  // What this counts, so the number cannot be read as something it is not: the invitations of this
  // influencer whose agreement reached COMPLETED, which is the step where the brand accepted the work
  // and the price was settled. It is not the number of campaigns that finished, and it is not a count
  // of published content: an invitation can be COMPLETED with no coverage, and a campaign can finish
  // with invitations that never got there. The brand-side number on the organization card counts the
  // other thing, campaigns whose own status is COMPLETED, so the two must never be compared or added.
  COMPLETED_CAMPAIGNS: () => sql`(select count(*) from invitations i where i.influencer_id = ${OUTER_ID} and i.status = 'COMPLETED') desc`,
  // الأحدث
  NEWEST: () => sql`${schema.influencers.createdAt} desc`,
};

/**
 * The order an influencer's avatar is picked in when more than one linked account has one.
 *
 * It is the order this product ranks platforms for a brand: the channel a brand reads first is the one
 * whose face it expects to see. The order is stated here, once, and nowhere else, so the card and the
 * profile cannot disagree about which picture is the person.
 */
/**
 * Growth across the window, or null when the window cannot state one.
 *
 * A single reading is not a delta, and a window whose first or last day carries no follower count
 * cannot be subtracted either: the provider answered without a number, and treating that as zero
 * would report a drop that never happened.
 */
function growth(points: { followers: number | null }[]): number | null {
  const first = points[0]?.followers;
  const last = points[points.length - 1]?.followers;
  if (points.length < 2 || first === null || first === undefined || last === null || last === undefined) return null;
  return last - first;
}

const AVATAR_PLATFORM_ORDER = ['YOUTUBE', 'INSTAGRAM', 'FACEBOOK', 'TIKTOK', 'X', 'SNAPCHAT'] as const;

const avatarRank = sql.raw(
  `case a.platform ${AVATAR_PLATFORM_ORDER.map((platform, index) => `when '${platform}' then ${index + 1}`).join(' ')} else ${AVATAR_PLATFORM_ORDER.length + 1} end`,
);

/** The same rule for accounts already in memory, so the profile cannot drift from the card. */
export function resolveAvatar(accounts: { platform: string; avatarUrl: string | null }[]): string | null {
  const rank = (platform: string) => {
    const index = AVATAR_PLATFORM_ORDER.indexOf(platform as (typeof AVATAR_PLATFORM_ORDER)[number]);
    return index === -1 ? AVATAR_PLATFORM_ORDER.length : index;
  };
  return [...accounts].sort((a, b) => rank(a.platform) - rank(b.platform)).find((account) => account.avatarUrl)?.avatarUrl ?? null;
}

/**
 * The same rule for the handle: the first verified account in the product's platform order.
 *
 * Verified only, because a PENDING row is a handle she typed and nobody checked, and the schema says an
 * advertiser-facing read never sees one. The profile and the card use this one function so a card cannot
 * name one channel while the profile it opens names another.
 */
export function resolveHandle(accounts: { platform: string; handle: string; status: string }[]): string | null {
  const rank = (platform: string) => {
    const index = AVATAR_PLATFORM_ORDER.indexOf(platform as (typeof AVATAR_PLATFORM_ORDER)[number]);
    return index === -1 ? AVATAR_PLATFORM_ORDER.length : index;
  };
  return [...accounts]
    .filter((account) => account.status === 'VERIFIED')
    .sort((a, b) => rank(a.platform) - rank(b.platform))[0]?.handle ?? null;
}

/**
 * The card projection every screen that draws an influencer uses: her name, where she is, how big her
 * largest channel is, her band, her categories and her picture. Exported because the campaign's
 * selection read draws the same card, and a second projection would be a second version of it.
 *
 * A function rather than a constant, because one column carries a window: the snapshot job writes its rows on
 * the operating day, so the window has to be read on that same day, and that day has to be decided when the
 * query is built. In a constant it would be decided once at import and served stale for the life of the
 * process - the same wrong day, for a different reason.
 */
export const influencerCardColumns = () => ({
  id: schema.influencers.id,
  displayName: schema.influencers.displayName,
  countryCode: schema.influencers.countryCode,
  city: schema.influencers.city,
  gender: schema.influencers.gender,
  categories: schema.influencers.categories,
  contentProfile: schema.influencers.contentProfile,
  isVerified: schema.influencers.isVerified,
  tier: schema.influencers.tier,
  licenseStatus: schema.influencers.licenseStatus,
  ratePerCampaignNet: schema.influencers.ratePerCampaignNet,
  rateCurrency: schema.influencers.rateCurrency,
  followers: sql<number>`(select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED')`.as('followers'),
  // The platform that follower figure came from: the bands are per platform, so the card has to know which
  // platform's bands to measure her against rather than assuming one.
  largestPlatform: sql<string | null>`(
    select a.platform::text from influencer_accounts a
    where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED'
    order by a.followers desc, a.platform limit 1
  )`.as('largest_platform'),
  // Her follower count on each platform, as a map. The band belongs to a platform, so a list filtered to one
  // platform has to measure her on that platform: a person with 200,000 on TikTok and 5,000 on Instagram is ميجا
  // in one view and نانو in the other, and showing the largest channel's band in both is a wrong number on the
  // screen rather than a tidy-up.
  platformFollowers: sql<Record<string, number>>`(
    select coalesce(jsonb_object_agg(p.platform, p.followers), '{}'::jsonb)
    from (
      select a.platform::text as platform, max(a.followers) as followers
      from influencer_accounts a
      where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED'
      group by 1
    ) p
  )`.as('platform_followers'),
  engagementRate: sql<number>`(select coalesce(max(a.engagement_rate), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED')`.as('engagement_rate'),
  // The highest average views any of the influencer's channels has recorded in the last 30 days.
  // Nullable with no default, like every other reading in this product: a profile whose channels were
  // never read has no figure, which is not the same as a figure of zero, and the card draws a dash.
  views: sql<number | null>`(
    select max(m.avg_views)
    from metric_snapshots m
    join influencer_accounts a on a.id = m.account_id
    where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED' and m.day >= ${operatingDayAgo(30)}::date
  )`.as('views'),
  // Where that figure came from - and it comes from the row that supplied the figure, not from a neighbour.
  //
  // Two ways a label can lie about the number beside it, both closed here:
  //   * `max` ignores nulls, so a window of null readings must produce no label either. The candidate rows are
  //     the ones equal to the maximum, so when every reading in the window is null there is no candidate and the
  //     answer is null - the same null the figure is. A label for a number that is not there is a claim.
  //   * a maximum shared by a DEMO row and a MEASURED row is not "whichever sorted first". Two sources agree on
  //     the top figure, so the honest answer is MIXED, the same three-valued shape the series reads use.
  viewsSource: sql<string | null>`(
    select case
      when count(*) = 0 then null
      when count(distinct e.source) > 1 then 'MIXED'
      else min(e.source)
    end
    from metric_snapshots e
    join influencer_accounts a on a.id = e.account_id
    where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED'
      and e.day >= ${operatingDayAgo(30)}::date
      and e.avg_views = (
        select max(m.avg_views)
        from metric_snapshots m
        join influencer_accounts a2 on a2.id = m.account_id
        where a2.influencer_id = ${OUTER_ID} and a2.status = 'VERIFIED'
          and m.day >= ${operatingDayAgo(30)}::date
          and m.avg_views is not null
      )
  )`.as('views_source'),
  // Null, never a placeholder: the portal draws initials when no linked account has a picture.
  avatarUrl: sql<string | null>`(select a.avatar_url from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED' and a.avatar_url is not null order by ${avatarRank} limit 1)`.as('avatar_url'),
  // The handle that goes under her name, chosen by the same platform order as the avatar so the picture and
  // the handle on one card always describe the same channel - and restricted to VERIFIED accounts for the
  // reason the column's own comment gives: a handle she typed and nobody checked must not reach a brand.
  // Null when no verified account exists, which the portal draws as a name alone rather than as "@".
  handle: sql<string | null>`(select a.handle from influencer_accounts a where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED' order by ${avatarRank} limit 1)`.as('handle'),
  // The two largest verified channels, for the card's «المنصات» block. The drawing prints a
  // per-platform follower figure on each card and the projection carried only the largest channel's
  // total, so the block could not be drawn without one request per card. Ordered by followers and
  // then by platform, so the same two channels come back in the same order every time a card is read.
  // An empty array when she has no verified channel: a placeholder channel would be a claim about an
  // account nobody has checked.
  accounts: sql<{ platform: string; followers: number }[]>`coalesce((
    select json_agg(channel order by channel.followers desc, channel.platform)
    from (
      select a.platform, a.followers
      from influencer_accounts a
      where a.influencer_id = ${OUTER_ID} and a.status = 'VERIFIED'
      order by a.followers desc, a.platform
      limit 2
    ) channel
  ), '[]'::json)`.as('accounts'),
});

export type FollowerBand = { name: string; labelAr: string; minFollowers: number; maxFollowers: number | null };

/**
 * Which configured band a follower count falls in, or null when it falls in none. A count outside every
 * band is null rather than the nearest band: the nearest band would be a guess about a person's size.
 * Shared so a card drawn on the campaign screen carries the same band as the same card in discovery.
 */
export function bandForFollowers(
  bands: readonly { name: string; labelAr: string; minFollowers: number; maxFollowers: number | null }[],
  followers: number | null,
): FollowerBand | null {
  if (followers === null) return null;
  // Both ends inclusive, because that is what a person reading "1000-10000" believes: somebody with exactly
  // 10,000 followers is in the band that ends at 10,000, not the one that starts there. Where two bands touch at
  // a number, the lower one wins - the first match - so the answer is the band whose range names it.
  const match = bands.find((band) => followers >= band.minFollowers && (band.maxFollowers === null || followers <= band.maxFollowers));
  return match ? { name: match.name, labelAr: match.labelAr, minFollowers: match.minFollowers, maxFollowers: match.maxFollowers } : null;
}

@Injectable()
export class InfluencersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
    private readonly categories: CategoriesService,
  ) {}

  /**
   * The follower band a profile falls in, from its largest channel. A follower count outside every
   * configured band returns null: the nearest band would be a guess about a person's size.
   */
  async followerBand(followers: number | null, platform: string | null = null) {
    if (followers === null) return null;
    // The bands belong to a platform: the one the view is filtered by, or her largest channel's where there is
    // no filter. A platform with no list of its own inherits Instagram's, which bandsForPlatform decides.
    return bandForFollowers(bandsForPlatform(await this.settings.get('followerBands'), platform), followers);
  }

  /**
   * The advertiser rating: the average of the ratings real brands left, and how many there are. An
   * unrated influencer has no rows at all, so the average is null with a count of zero rather than
   * a zero score.
   */
  async advertiserRating(influencerId: string) {
    const [row] = await this.db
      .select({
        count: sql<number>`count(*)::int`,
        average: sql<string | null>`avg(${schema.influencerRatings.score})`,
      })
      .from(schema.influencerRatings)
      .where(eq(schema.influencerRatings.influencerId, influencerId));
    const count = row?.count ?? 0;
    const average = row?.average === null || row?.average === undefined ? null : Number(Number(row.average).toFixed(1));
    return { average: count > 0 ? average : null, count };
  }

  /**
   * One brand's rating of one influencer for one campaign. The triple is unique, so a second rating
   * corrects the first instead of stacking another. Only a brand that actually invited this person
   * to that campaign may rate them: a rating needs a collaboration behind it.
   */
  async rate(ctx: BrandContext, influencerId: string, input: { campaignId: string; score: number; comment?: string }) {
    const [influencer] = await this.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.id, influencerId), discoverable));
    if (!influencer) throw new NotFoundException('Influencer not found');

    const [worked] = await this.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(
        and(
          eq(schema.invitations.influencerId, influencerId),
          eq(schema.invitations.campaignId, input.campaignId),
          eq(schema.campaigns.brandId, ctx.brandId),
        ),
      );
    if (!worked) throw new BadRequestException('This influencer was not invited to that campaign');

    const [row] = await this.db
      .insert(schema.influencerRatings)
      .values({
        brandId: ctx.brandId,
        campaignId: input.campaignId,
        influencerId,
        score: input.score,
        comment: input.comment,
      })
      .onConflictDoUpdate({
        target: [schema.influencerRatings.brandId, schema.influencerRatings.campaignId, schema.influencerRatings.influencerId],
        set: { score: input.score, comment: input.comment, updatedAt: new Date() },
      })
      .returning();
    return { ...row, rating: await this.advertiserRating(influencerId) };
  }

  /**
   * The cities the discovery filter can offer, taken from the profiles a brand can actually see.
   *
   * A fixed city list would offer places with nobody in them and miss the ones that do exist, so the
   * options come through the same gate the list uses: approved and visible only. Country is optional
   * so the rail can refill its city select when the country changes, and both are returned together
   * so one call can serve the whole rail.
   */
  async cities(country?: string) {
    const rows = await this.db
      .select({ countryCode: schema.influencers.countryCode, city: schema.influencers.city })
      .from(schema.influencers)
      .where(
        and(
          discoverable,
          sql`${schema.influencers.city} is not null`,
          sql`length(trim(${schema.influencers.city})) > 0`,
          country ? eq(schema.influencers.countryCode, country) : sql`true`,
        ),
      )
      .groupBy(schema.influencers.countryCode, schema.influencers.city)
      .orderBy(asc(schema.influencers.countryCode), asc(schema.influencers.city));
    return { items: rows.map((row) => ({ countryCode: row.countryCode, city: row.city as string })) };
  }

  async search(ctx: BrandContext, input: SearchInput) {
    const visible = discoverable;
    const predicate = input.filter ? compileFilter(input.filter, { brandId: ctx.brandId }) : undefined;
    const named = input.q ? namedSearch(input.q) : undefined;
    const brackets = compilePlatformFilters(input.platformFilters);
    const conditions = [visible, predicate, named, brackets].filter((part): part is NonNullable<typeof part> => part !== undefined);
    const where = conditions.length === 1 ? conditions[0] : and(...conditions);

    const [rows, [{ count }]] = await Promise.all([
      this.db
        .select(influencerCardColumns())
        .from(schema.influencers)
        .where(where)
        // The sort key alone ties (equal credibility, followers or engagement), so the id settles it.
        .orderBy(SORTS[input.sort](), schema.influencers.id)
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize),
      this.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers).where(where),
    ]);
    // The tier is computed here, not read from the row: the bands are the rule, and the stored column
    // is a leftover an operator used to type into.
    const bands = await this.settings.get('tiers');
    // The band the card prints next to the performance index. It was only on the detail read, so every
    // card on the discovery screen drew an empty space where «ماكرو» belongs. Computed for the page from
    // the same setting the profile uses, so a card and the profile it opens cannot disagree.
    const followerBands = await this.settings.get('followerBands');
    // The platform the view is filtered by, when it is filtered to exactly one: her band then comes from that
    // platform's followers, not from her largest channel. With no filter, or with several platforms chosen,
    // there is no single platform to read, so the band is her largest channel's - the same rule everywhere.
    const narrowed = selectedPlatforms(input.filter);
    const bandPlatform = narrowed.length === 1 ? narrowed[0] : null;
    const items = rows.map((row) => {
      const perPlatform = (row.platformFollowers ?? {}) as Record<string, number>;
      const followers = bandPlatform ? (perPlatform[bandPlatform] ?? null) : (row.followers ?? null);
      return {
        ...row,
        tier: tierForBands(bands, { followers: row.followers, engagementRate: row.engagementRate }),
        followerBand: bandForFollowers(bandsForPlatform(followerBands, bandPlatform ?? row.largestPlatform ?? null), followers),
      };
    });
    return { items, total: count, page: input.page, pageSize: input.pageSize };
  }

  /**
   * The discovery rail's numbers: how many influencers match the current filter, per platform.
   *
   * Each count is people, not accounts: the influencers with a verified account on that platform who would
   * remain if it were chosen. An influencer with accounts on two platforms is counted once in each, so the
   * per-platform counts add up to more than the total, and the difference is exactly the people on two. These
   * are not post counts. The
   * frame says "posts", and there is no post table in this product: `metric_snapshots` holds one row per
   * account per day, with average views, likes and comments, and nothing per post. A literal post count would
   * need a posts table and a collector that fills it; until then the honest number is the one that exists.
   *
   * The platform's own condition is lifted out of the filter before counting (see `withoutPlatform`), so the
   * rail stays a way to switch platforms instead of zeroing every other column the moment one is chosen. The
   * response says whether that lift was possible, so a caller drawing the numbers cannot mistake a scoped
   * count for an unscoped one.
   */
  async facets(ctx: BrandContext, input: FacetsInput) {
    const visible = discoverable;
    const named = input.q ? namedSearch(input.q) : undefined;
    const facetFilter = input.filter ? withoutPlatform(input.filter) : undefined;
    const platformFilterApplied = facetFilter !== undefined && input.filter !== undefined && facetFilter === input.filter;

    const whereFor = (filter: FacetsInput['filter'], exceptPlatform?: string) => {
      const predicate = filter ? compileFilter(filter, { brandId: ctx.brandId }) : undefined;
      // The counted platform's own bracket is lifted, like the platform field itself: the number answers "how
      // many if I chose this one", and applying the bracket of the platform being chosen would answer a
      // different question than the rail asks.
      const brackets = compilePlatformFilters(input.platformFilters, exceptPlatform);
      const conditions = [visible, predicate, named, brackets].filter((part): part is NonNullable<typeof part> => part !== undefined);
      return conditions.length === 1 ? conditions[0] : and(...conditions);
    };

    // With per-platform brackets the counts cannot come from one grouped query any more: each platform's number
    // lifts its own bracket and applies the others, so each is a different predicate. Without brackets the one
    // grouped read stays, because six queries where one will do is a cost with nothing bought.
    const hasBrackets = (input.platformFilters?.length ?? 0) > 0;
    const [counts, [{ total }]] = await Promise.all([
      hasBrackets
        ? Promise.all(
            PLATFORMS.map(async (platform) => {
              const [row] = await this.db
                .select({ count: sql<number>`count(*)::int` })
                .from(schema.influencers)
                .where(and(whereFor(facetFilter, platform), platformAccountExists(platform)));
              return { platform, count: row?.count ?? 0 };
            }),
          )
        : this.db
            .select({
              platform: schema.influencerAccounts.platform,
              // People, not accounts: a person with two Instagram channels is counted once on the rail, the same
              // way she is one card in the list the rail narrows.
              count: sql<number>`count(distinct ${schema.influencers.id})::int`,
            })
            .from(schema.influencers)
            .innerJoin(
              schema.influencerAccounts,
              and(eq(schema.influencerAccounts.influencerId, schema.influencers.id), eq(schema.influencerAccounts.status, 'VERIFIED')),
            )
            .where(whereFor(facetFilter))
            .groupBy(schema.influencerAccounts.platform),
      // The total is the list's total: the count under the filter exactly as the caller sent it, so the rail's
      // headline and the list below it cannot disagree. Only the per-platform numbers lift the platform out.
      this.db.select({ total: sql<number>`count(*)::int` }).from(schema.influencers).where(whereFor(input.filter)),
    ]);

    return {
      total,
      platformFilterApplied,
      platforms: PLATFORMS.map((platform) => ({
        platform,
        count: counts.find((row) => row.platform === platform)?.count ?? 0,
      })),
      // The chips the عدد المتابعين filter draws, as the same four fields a card carries per influencer, read from
      // the setting the cards are measured against - so a chip and the people it selects cannot describe different
      // ranges. Ordered smallest floor first here rather than in the caller: two clients sorting one list by their
      // own copy of the rule is how two screens start disagreeing again.
      //
      // Every platform inherits this list today (`bandsForPlatform`), so there is one set of chips whatever the
      // platform filter says. The day a platform gets its own boundaries, the chips follow the platform in play and
      // this line is where that changes.
      followerBands: bandsForPlatform(await this.settings.get('followerBands'), DEFAULT_BAND_PLATFORM)
        .map(({ name, labelAr, minFollowers, maxFollowers }) => ({ name, labelAr, minFollowers, maxFollowers }))
        .sort((a, b) => a.minFollowers - b.minFollowers),
    };
  }

  /**
   * One row per channel, with the averages the profile's channel table shows. The averages come
   * from the same daily snapshots the charts read, over a window, and stay null when a channel has
   * no readings rather than pretending to be zero.
   */
  async channels(id: string, days = 30) {
    const [influencer] = await this.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.id, id), discoverable));
    if (!influencer) throw new NotFoundException('Influencer not found');

    const accounts = await this.db
      .select()
      .from(schema.influencerAccounts)
      .where(and(eq(schema.influencerAccounts.influencerId, id), eq(schema.influencerAccounts.status, 'VERIFIED')))
      .orderBy(desc(schema.influencerAccounts.followers));

    // The snapshot job writes its rows on the operating zone's day (worker/handlers.ts), so this window
    // has to be read on that same day. Read in UTC it started a day late every night between midnight and
    // 02:00 Cairo, and the newest point fell outside the range.
    const from = dateKeyInOperatingZone(new Date(Date.now() - days * 86_400_000));
    const rows = await this.db
      .select({
        accountId: schema.metricSnapshots.accountId,
        samples: sql<number>`count(*)::int`,
        avgViews: sql<number | null>`round(avg(${schema.metricSnapshots.avgViews}))::int`,
        avgLikes: sql<number | null>`round(avg(${schema.metricSnapshots.avgLikes}))::int`,
        avgComments: sql<number | null>`round(avg(${schema.metricSnapshots.avgComments}))::int`,
        // The averages above are over a window, so the window itself says what it is made of: one kind of row, or a
        // blend of seeded history and a real reading that started landing inside it.
        source: sql<string>`case
          when bool_or(${schema.metricSnapshots.source} = 'DEMO') and bool_or(${schema.metricSnapshots.source} = 'MEASURED') then 'MIXED'
          when bool_or(${schema.metricSnapshots.source} = 'DEMO') then 'DEMO'
          else 'MEASURED'
        end`,
      })
      .from(schema.metricSnapshots)
      .innerJoin(schema.influencerAccounts, eq(schema.influencerAccounts.id, schema.metricSnapshots.accountId))
      .where(and(eq(schema.influencerAccounts.influencerId, id), gte(schema.metricSnapshots.day, from)))
      .groupBy(schema.metricSnapshots.accountId);

    return accounts.map((account) => {
      const stats = rows.find((r) => r.accountId === account.id);
      return {
        accountId: account.id,
        platform: account.platform,
        handle: account.handle,
        followers: account.followers,
        engagementRate: account.engagementRate,
        // What the platform says about the account itself, nulls intact: the screen answers «مش متقرأ لسه» for a
        // field nobody has read rather than drawing a zero or a dash that means nothing (WORK.md items 33-34).
        facts: accountFactsOf(account),
        verification: verificationState(account.isVerified),
        windowDays: days,
        samples: stats?.samples ?? 0,
        avgViews: stats?.avgViews ?? null,
        avgLikes: stats?.avgLikes ?? null,
        avgComments: stats?.avgComments ?? null,
        // The same rule as every other read of this table: the figures above are labelled, or they are not shown as
        // measurements. Null when the window has no rows at all.
        seriesSource: (stats?.source as 'DEMO' | 'MEASURED' | 'MIXED' | undefined) ?? null,
      };
    });
  }

  /** Full profile: accounts, 15-day snapshots, 7-day forecast and lookalikes. */
  /**
   * The full profile a detail screen renders. `ctx` is the brand asking, or null for the platform's own
   * console: a brand sees only the discoverable profiles and counts the campaigns it ran with her, and
   * the platform sees every profile and counts every brand. One computation, two scopes.
   */
  async detail(ctx: BrandContext | null, id: string) {
    const [influencer] = await this.db
      .select()
      .from(schema.influencers)
      .where(ctx ? and(eq(schema.influencers.id, id), discoverable) : eq(schema.influencers.id, id));
    if (!influencer) throw new NotFoundException('Influencer not found');

    // What she asks for her work, one row per post type per currency. The brand reads this to know what
    // an invitation to her would offer; it is not a ceiling anything is checked against.
    const rates = await this.db
      .select({
        type: schema.influencerRates.type,
        currency: schema.influencerRates.currency,
        amountNet: schema.influencerRates.amountNet,
      })
      .from(schema.influencerRates)
      .where(eq(schema.influencerRates.influencerId, id))
      .orderBy(asc(schema.influencerRates.type), asc(schema.influencerRates.currency));


    const accounts = await this.db
      .select()
      .from(schema.influencerAccounts)
      .where(and(eq(schema.influencerAccounts.influencerId, id), eq(schema.influencerAccounts.status, 'VERIFIED')))
      .orderBy(desc(schema.influencerAccounts.followers));

    const snapshots = await this.db
      .select({
        accountId: schema.metricSnapshots.accountId,
        day: schema.metricSnapshots.day,
        followers: schema.metricSnapshots.followers,
        avgViews: schema.metricSnapshots.avgViews,
        avgLikes: schema.metricSnapshots.avgLikes,
        avgComments: schema.metricSnapshots.avgComments,
        source: schema.metricSnapshots.source,
      })
      .from(schema.metricSnapshots)
      .innerJoin(schema.influencerAccounts, eq(schema.influencerAccounts.id, schema.metricSnapshots.accountId))
      .where(and(eq(schema.influencerAccounts.influencerId, id), eq(schema.influencerAccounts.status, 'VERIFIED')))
      .orderBy(asc(schema.metricSnapshots.day));

    const charts = accounts.map((account) => {
      const series = snapshots
        .filter((s) => s.accountId === account.id)
        .slice(-15)
        .map((s) => ({ day: s.day, followers: s.followers, avgViews: s.avgViews, avgLikes: s.avgLikes, avgComments: s.avgComments, source: s.source }));
      return {
        accountId: account.id,
        platform: account.platform,
        handle: account.handle,
        facts: accountFactsOf(account),
        // Three states, not two: a badge nobody has read is not a badge that came back negative.
        verification: verificationState(account.isVerified),
        series,
        // A chart is drawn from one or the other, never from a blend nobody declared: DEMO, MEASURED or MIXED, so the
        // screen can say in one line what the line it is drawing actually is.
        seriesSource: seriesSourceOf(series),
        forecast: linearForecast(series),
      };
    });

    // A pair is one row naming two people, and it does not say which of them the row was written for:
    // whoever is named by the row is as similar as whoever owns it. Reading only the forward column hid
    // every pair from the profile on the other side of it, which is how a person could be named by a pair
    // and still see an empty section.
    const [forward, backward] = await Promise.all([
      this.lookalikesFrom('influencerId', id),
      this.lookalikesFrom('lookalikeInfluencerId', id),
    ]);
    const lookalikes = [...new Map([...forward, ...backward].map((person) => [person.id, person])).values()];

    const [worked] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(
        ctx
          ? and(eq(schema.invitations.influencerId, id), eq(schema.campaigns.brandId, ctx.brandId))
          : eq(schema.invitations.influencerId, id),
      );

    const largest = accounts.length ? Math.max(...accounts.map((a) => a.followers)) : null;
    // The channel that number came from, because the bands belong to a platform: the band shown on her profile is
    // the band of the platform her largest channel is on.
    const largestAccount = accounts.reduce<{ platform: string; followers: number } | null>(
      (best, account) => (best === null || account.followers > best.followers ? { platform: account.platform, followers: account.followers } : best),
      null,
    );
    // The same rule the card uses, from the same numbers, so a profile and its card cannot disagree.
    const engagementRate = accounts.length
      ? Math.max(...accounts.map((a) => a.engagementRate ?? 0))
      : null;
    const bands = await this.settings.get('tiers');
    /**
     * What a brand may not read, taken out of the row rather than left out of a select, because this read returns
     * `{ ...influencer, ... }` and the row is the whole table.
     *
     * Four kinds, and the reasoning is the point - each was a decision, not a tidy-up:
     *
     * - **Storage keys.** `photoKey` and `licenseDocumentKey` are the names of objects in the bucket. The
     *   `myProfileSchema` comment promises "the stored key never appears in a response, exactly like the photo's";
     *   it appeared in this one. A brand has no use for either and the safe reading is that they must not have them.
     * - **The platform's private review.** `approvalStatus`, `reviewedAt` and `rejectionReason` are an operator's
     *   judgement about her account, including why it was refused. That is between the platform and her.
     * - **Her own answers about herself.** `religion` (the schema's own rule: "no advertiser-facing read exposes
     *   it") and `address` - the brand screen draws her city, and her street is not a fact about her work.
     * - **The terms she accepted.** `termsAcceptedAt`, `termsReceivedAt`, `termsVersion` are a record of her
     *   consent held for the platform, not a credential a brand reads.
     *
     * `createdAt`/`updatedAt` go too: the payload already names the same fact as `joinedAt`, and two names for one
     * value is how a screen ends up printing a row's internals.
     *
     * The platform admin's read keeps every one of them - `ctx` is null there, which is a different audience with a
     * different job - and her own routes do not come through this method at all.
     */
    const ADVERTISER_WITHHELD = [
      'religion',
      'address',
      'photoKey',
      'licenseDocumentKey',
      'approvalStatus',
      'reviewedAt',
      'rejectionReason',
      'termsAcceptedAt',
      'termsReceivedAt',
      'termsVersion',
      'createdAt',
      'updatedAt',
    ] as const;
    const profile = ctx
      ? (Object.fromEntries(Object.entries(influencer).filter(([key]) => !(ADVERTISER_WITHHELD as readonly string[]).includes(key))) as typeof influencer)
      : influencer;
    return {
      ...profile,
      // The row's own creation time, under the name the screen uses for it. `createdAt` is what the column is
      // called; «تاريخ الانضمام للمنصة» is what it means to a brand reading the profile (#529).
      joinedAt: influencer.createdAt.toISOString(),
      tier: tierForBands(bands, { followers: largest, engagementRate }),
      avatarUrl: resolveAvatar(accounts),
      handle: resolveHandle(accounts as { platform: string; handle: string; status: string }[]),
      accounts,
      charts,
      lookalikes,
      workedWithBrandCampaigns: worked.count,
      followerBand: await this.followerBand(largest, largestAccount?.platform ?? null),
      advertiserRating: await this.advertiserRating(id),
      // Her posted rates, as rows rather than one number: the shape is the superset, and a screen that
      // shows one number is a screen that filters this list by the currency it is working in.
      rates,
    };
  }

  /** Everyone paired with this profile on one side of the pair table, in the console's row shape. */
  private lookalikesFrom(side: 'influencerId' | 'lookalikeInfluencerId', id: string) {
    const pairs = schema.influencerLookalikes;
    const mine = pairs[side];
    const theirs = side === 'influencerId' ? pairs.lookalikeInfluencerId : pairs.influencerId;
    return this.db
      .select({
        id: schema.influencers.id,
        displayName: schema.influencers.displayName,
        categories: schema.influencers.categories,
      })
      .from(pairs)
      .innerJoin(schema.influencers, eq(schema.influencers.id, theirs))
      .where(eq(mine, id));
  }

  /** Resolves the influencer row behind an INFLUENCER account, or refuses. */
  async requireByUserId(userId: string) {
    const [row] = await this.db.select().from(schema.influencers).where(eq(schema.influencers.userId, userId));
    if (!row) throw new ForbiddenException('No influencer profile for this account');
    return row;
  }

  async me(userId: string) {
    const [row] = await this.db.select().from(schema.influencers).where(eq(schema.influencers.userId, userId));
    if (!row) throw new NotFoundException('No influencer profile for this account');
    const accounts = await this.db.select().from(schema.influencerAccounts).where(eq(schema.influencerAccounts.influencerId, row.id));
    // The photo she chose, signed for this read. The key itself never leaves the server: a key is not a link,
    // and the app has nothing to do with one. A person without a photo gets null here and keeps the avatar her
    // linked account already gives her.
    // The licence key is held back for the same reason the photo's is: a key is not a link, and the document
    // sits in a private store. What she gets is a short-lived signed URL, and null when she has not uploaded one.
    const { photoKey, licenseDocumentKey, ...profile } = row;
    const photo = photoKey ? await this.storage.downloadForInfluencerPhoto(row.id, photoKey) : null;
    // Only a key that names her is signed. An operator may record a document the platform already holds
    // under some other prefix, and that must leave her read working with no link rather than answering 404
    // on the whole profile.
    const licence =
      licenseDocumentKey && licenceOfKey(licenseDocumentKey) === row.id.toLowerCase()
        ? await this.storage.downloadForInfluencerLicence(row.id, licenseDocumentKey)
        : null;
    return {
      ...profile,
      avatarUrl: photo?.url ?? null,
      avatarExpiresAt: photo ? new Date(photo.expiresAt as string | number).toISOString() : null,
      licenseDocumentUrl: licence?.url ?? null,
      licenseDocumentExpiresAt: licence ? new Date(licence.expiresAt as string | number).toISOString() : null,
      accounts,
    };
  }

  /**
   * Record her acceptance of the published terms, once.
   *
   * The signup transaction stamps the same three columns and is the only other place they are written. An account
   * created before those columns existed therefore has no acceptance on record and, until this route, no way to
   * give one - and a screen that drew a tick box with no route behind it would record nothing while looking like
   * evidence, which is worse than having no tick box at all.
   *
   * Three rules, and all three are the server's:
   *
   * - **The version is checked against the one published now.** A stale app is told the terms changed instead of
   *   silently agreeing to text it never showed, and an unpublished page is refused rather than recorded as a
   *   version nobody can look up.
   * - **Both timestamps are this clock**, never the client's: her device's clock is what she ticked by and it can
   *   be wrong, which is exactly why the receipt time is not hers to send.
   * - **Once per account.** The per-account versus per-campaign question went to the owner and is unanswered, so
   *   the default stands: a second acceptance is refused rather than overwriting the first. The refusal is also
   *   the honest answer to a retry, since the record it would write already exists.
   *
   * The check and the write are two steps because the sentence has to be specific, but the write carries the same
   * condition in its WHERE clause: two taps racing each other cannot both land, and the one that loses is refused
   * with the same code rather than overwriting the first acceptance.
   */
  async acceptTerms(userId: string, input: { version: string }) {
    const [held] = await this.db
      .select({ acceptedAt: schema.influencers.termsAcceptedAt })
      .from(schema.influencers)
      .where(eq(schema.influencers.userId, userId));
    if (!held) throw new NotFoundException('No influencer profile for this account');
    if (held.acceptedAt) throw new ConflictException({ code: 'TERMS_ALREADY_ACCEPTED', message: 'Terms already accepted for this account' });

    const published = await publishedTermsVersion(this.db);
    if (published === null) {
      throw new ConflictException({ code: 'TERMS_NOT_PUBLISHED', message: 'No terms are published, so there is nothing to accept' });
    }
    if (input.version.trim() !== published) {
      throw new ConflictException({ code: 'TERMS_VERSION_STALE', message: 'The terms changed since this screen was loaded' });
    }

    const now = new Date();
    const [written] = await this.db
      .update(schema.influencers)
      .set({ termsAcceptedAt: now, termsReceivedAt: now, termsVersion: published, updatedAt: now })
      .where(and(eq(schema.influencers.userId, userId), isNull(schema.influencers.termsAcceptedAt)))
      .returning({ id: schema.influencers.id });
    if (!written) throw new ConflictException({ code: 'TERMS_ALREADY_ACCEPTED', message: 'Terms already accepted for this account' });
    return this.me(userId);
  }

  /** The ticket she uploads her own photo through. The key is named by the server, under her own id. */
  async photoTicket(userId: string, input: { contentType: string; byteSize: number }) {
    const me = await this.requireByUserId(userId);
    return this.storage.uploadForInfluencerPhoto(me.id, input);
  }

  /**
   * The same door for a browser, which cannot PUT at the bucket.
   *
   * The bytes are posted here and the server writes them; the key that comes back is the one `setPhoto`
   * expects, checked against her own id exactly as before.
   */
  async photoObject(userId: string, input: { contentType: string; bytes: Buffer }) {
    const me = await this.requireByUserId(userId);
    return this.storage.putForInfluencerPhoto(me.id, input);
  }

  /**
   * The key she submitted, once the object behind it is really there.
   *
   * The key is checked against her own id and not merely its shape: a ticket names one prefix, and a key from
   * somebody else's prefix would otherwise point her profile at another person's file. The object is then
   * looked up in the store, so a key nobody ever uploaded to is refused instead of stored as a broken photo.
   */
  async setPhoto(userId: string, key: string) {
    const me = await this.requireByUserId(userId);
    if (photoOfKey(key) !== me.id.toLowerCase()) {
      throw new BadRequestException({ code: 'PHOTO_INVALID_KEY', message: 'الصورة دي مش بتاعتك. ارفعي صورة من حسابك.' });
    }
    const object = await this.storage.statObject(key);
    if (!object) {
      throw new NotFoundException({ code: 'PHOTO_KEY_NOT_FOUND', message: 'مفيش صورة مرفوعة بالرابط ده. جرّبي ترفعيها تاني.' });
    }
    await this.db
      .update(schema.influencers)
      .set({ photoKey: key, updatedAt: new Date() })
      .where(eq(schema.influencers.id, me.id));
    return this.me(userId);
  }

  /** Removing the photo she set. A profile with no photo is a normal state, not an error, but asking to remove
   * a photo that is not there is worth saying plainly rather than answering as if something happened. */
  async clearPhoto(userId: string) {
    const me = await this.requireByUserId(userId);
    if (!me.photoKey) {
      throw new NotFoundException({ code: 'PROFILE_PHOTO_MISSING', message: 'مفيش صورة على حسابك عشان تتشال.' });
    }
    await this.db
      .update(schema.influencers)
      .set({ photoKey: null, updatedAt: new Date() })
      .where(eq(schema.influencers.id, me.id));
    return this.me(userId);
  }

  /**
   * Her licence document, posted here and written by the server.
   *
   * The same door her photo has, for the same reason: the browser cannot write at the private bucket. The
   * key comes back to her, and `setLicenceDocument` is what puts it on her profile - so an upload nobody
   * submitted is an object in the store, not a claim on her row.
   */
  async licenceObject(userId: string, input: { contentType: string; bytes: Buffer }) {
    const me = await this.requireByUserId(userId);
    return this.storage.putForInfluencerLicence(me.id, input);
  }

  /**
   * The licence document she uploaded, once the object behind it is really there.
   *
   * Only the document. The issuer, the number and the expiry are the operator's to record, because a
   * licence is a claim somebody verifies: a self-declared expiry would be a document saying when it
   * expires, and the whole point of the field is that somebody checked. What she can do is show the
   * paper, which is what makes the verification possible at all.
   */
  async setLicenceDocument(userId: string, key: string) {
    const me = await this.requireByUserId(userId);
    if (licenceOfKey(key) !== me.id.toLowerCase()) {
      throw new BadRequestException({ code: 'LICENCE_INVALID_KEY', message: 'الملف ده مش بتاعك. ارفعي ترخيصك من حسابك.' });
    }
    const object = await this.storage.statObject(key);
    if (!object) {
      throw new NotFoundException({ code: 'LICENCE_KEY_NOT_FOUND', message: 'مفيش ملف مرفوع بالرابط ده. جرّبي ترفعيه تاني.' });
    }
    await this.db
      .update(schema.influencers)
      .set({ licenseDocumentKey: key, updatedAt: new Date() })
      .where(eq(schema.influencers.id, me.id));
    return this.me(userId);
  }

  /**
   * Her country's currency, or a refusal. A rate with no currency is not a rate: it is a number nobody
   * can pay, and writing it would look like a price while being unreadable by every campaign.
   */
  private async currencyForCountry(influencer: { countryCode: string | null }): Promise<string> {
    if (!influencer.countryCode) {
      throw new BadRequestException({
        code: 'COUNTRY_NOT_SET',
        message: 'حددي دولتك أولًا، فسعرك يُكتب بعملة دولتك.',
      });
    }
    const [country] = await this.db
      .select({ currency: schema.countries.currency })
      .from(schema.countries)
      .where(eq(schema.countries.code, influencer.countryCode));
    if (!country) {
      throw new BadRequestException({
        code: 'COUNTRY_NOT_SUPPORTED',
        message: 'دولتك غير مفعّلة على المنصة، فمفيش عملة تتكتب بيها أسعارك.',
      });
    }
    return country.currency;
  }

  /**
   * What she asks for her work: one number per post type, in her country's currency. The currency is not
   * hers to choose and is never taken from the request - it is read from her profile's country - so this
   * returns it for the screen to label the field rather than to edit it.
   */
  async myRates(userId: string) {
    const me = await this.requireByUserId(userId);
    const currency = await this.currencyForCountry(me);
    const rates = await this.db
      .select({ type: schema.influencerRates.type, amountNet: schema.influencerRates.amountNet })
      .from(schema.influencerRates)
      .where(and(eq(schema.influencerRates.influencerId, me.id), eq(schema.influencerRates.currency, currency)))
      .orderBy(asc(schema.influencerRates.type));
    return { currency, rates };
  }

  /**
   * Saves the prices she typed. A null amount removes the price for that type rather than storing zero:
   * zero is a price and "I do not do this kind of work" is not. The currency comes from her country, and
   * anything the client sends for it is ignored because the field is not the client's to set.
   */
  async setMyRates(userId: string, input: { rates: Array<{ type: string; amountNet: number | null }> }) {
    const me = await this.requireByUserId(userId);
    const currency = await this.currencyForCountry(me);
    for (const rate of input.rates) {
      if (rate.amountNet === null) {
        await this.db
          .delete(schema.influencerRates)
          .where(
            and(
              eq(schema.influencerRates.influencerId, me.id),
              eq(schema.influencerRates.type, rate.type as never),
              eq(schema.influencerRates.currency, currency),
            ),
          );
        continue;
      }
      await this.db
        .insert(schema.influencerRates)
        .values({ influencerId: me.id, type: rate.type as never, currency, amountNet: rate.amountNet })
        .onConflictDoUpdate({
          target: [schema.influencerRates.influencerId, schema.influencerRates.type, schema.influencerRates.currency],
          set: { amountNet: rate.amountNet, updatedAt: new Date() },
        });
    }
    return this.myRates(userId);
  }

  /**
   * Her own linked accounts, with the readings the screen shows. Every account is here, PENDING ones
   * included: this is the one view where a handle she typed but nobody verified is hers to see.
   */
  async myAccounts(userId: string) {
    const me = await this.requireByUserId(userId);
    const accounts = await this.db
      .select()
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.influencerId, me.id))
      .orderBy(asc(schema.influencerAccounts.createdAt));
    const snapshots = await this.db
      .select({
        accountId: schema.metricSnapshots.accountId,
        day: schema.metricSnapshots.day,
        followers: schema.metricSnapshots.followers,
        avgViews: schema.metricSnapshots.avgViews,
        source: schema.metricSnapshots.source,
      })
      .from(schema.metricSnapshots)
      .innerJoin(schema.influencerAccounts, eq(schema.influencerAccounts.id, schema.metricSnapshots.accountId))
      .where(eq(schema.influencerAccounts.influencerId, me.id))
      .orderBy(asc(schema.metricSnapshots.day));

    return accounts.map((account) => {
      const points = snapshots.filter((s) => s.accountId === account.id).slice(-15);
      const latest = points[points.length - 1];
      return {
        id: account.id,
        platform: account.platform,
        handle: account.handle,
        status: account.status,
        formats: account.formats,
        followers: account.followers,
        engagementRate: account.engagementRate,
        // The last reading the platform published. Averaging the daily readings would invent a figure
        // the platform never stated, so the latest one is used and stays null when there is none.
        avgViews: latest?.avgViews ?? null,
        avatarUrl: account.avatarUrl,
        series: points.map((p) => ({ day: p.day, followers: p.followers, source: p.source })),
        // The account's own screen says it too: she should not be shown a seeded line as her growth any more than a
        // brand should.
        seriesSource: seriesSourceOf(points),
        // Growth across the window she is looking at. One reading is not a delta, and neither is a
        // window with a day the provider did not publish a count for: both ends must be numbers.
        delta: growth(points),
      };
    });
  }

  /**
   * The link-only entry: a platform and a handle, stored PENDING. Nothing is read from the platform
   * here, which is why this path needs no OAuth review; proving the handle is hers is a separate act.
   */
  async linkAccount(userId: string, input: { platform: (typeof PLATFORMS)[number]; handle: string }) {
    const me = await this.requireByUserId(userId);
    // The handle as a person types it: an @ prefix and surrounding space are how it is copied, not
    // part of the name the platform stores.
    const handle = input.handle.trim().replace(/^@+/, '');
    if (!handle) throw new BadRequestException('A handle is required to link an account');
    const [clash] = await this.db
      .select({ id: schema.influencerAccounts.id })
      .from(schema.influencerAccounts)
      .where(
        and(
          eq(schema.influencerAccounts.platform, input.platform),
          sql`lower(${schema.influencerAccounts.handle}) = lower(${handle})`,
        ),
      );
    // A handle names one account. Linking it a second time would put the same channel on two profiles
    // and count its followers twice, so the second attempt is refused rather than stored.
    if (clash) throw new ConflictException('That handle is already linked');
    const [row] = await this.db
      .insert(schema.influencerAccounts)
      .values({ influencerId: me.id, platform: input.platform, handle, status: 'PENDING' })
      .returning();
    return row;
  }

  /** Influencer edits their own profile. Licensing and verification stay platform-controlled. */
  async updateMe(userId: string, patch: Record<string, unknown>) {
    // A category that is not in the table is refused by name before anything is written: the constant made an
    // unknown code impossible, and the table has to do it explicitly or a brand's screen shows a blank category.
    if (Array.isArray(patch.categories)) {
      const [current] = await this.db
        .select({ categories: schema.influencers.categories })
        .from(schema.influencers)
        .where(eq(schema.influencers.userId, userId));
      const held = Array.isArray(current?.categories) ? (current.categories as string[]) : [];
      await this.categories.assertKnown(patch.categories as string[], held);
    }
    const values: Record<string, unknown> = { ...patch };
    // A field she cleared arrives as an empty string. Storing "" would read as an answer on every screen, so
    // it becomes null: "not answered" and "answered with nothing" must not look the same.
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === 'string' && value.trim() === '') values[key] = null;
    }
    // The year is kept in step with the date. birthYear is what the older screens and the age filter read,
    // and a profile that stores a birth date while still reporting a different birth year would answer two
    // ages for the same person.
    //
    // Clearing the date clears the year in the same statement: a derived value must not outlive the thing it was
    // derived from, or the age filter goes on filtering her by a date she took back. One `set` object, one UPDATE -
    // two writes could half-succeed and leave the pair disagreeing.
    if (values.birthDate === null) {
      values.birthDate = null;
      values.birthYear = null;
    } else if (typeof values.birthDate === 'string') {
      values.birthYear = Number(values.birthDate.slice(0, 4));
    }
    const [row] = await this.db
      .update(schema.influencers)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(schema.influencers.userId, userId))
      .returning();
    if (!row) throw new NotFoundException('No influencer profile for this account');
    // The answer is the read's own shape, not the row. The row carries the photo key and the licence key, and a
    // key is not a link: returning it here sent `licenseDocumentKey` to the app while dropping the signed
    // `licenseDocumentUrl`, `avatarUrl` and the accounts list the document promises, so her photo and licence
    // went blank the moment she saved. One shape, built in one place.
    return this.me(userId);
  }
}

/**
 * Escapes the wildcards a LIKE pattern would otherwise honour, so a search for "100%" matches that
 * text rather than every row, and a search for "_" matches an underscore.
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}
