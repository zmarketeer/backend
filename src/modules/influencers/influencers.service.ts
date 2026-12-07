import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { SettingsService } from '../platform/settings.service.js';
import { compileFilter, filterNodeSchema } from './filters.js';
import { linearForecast } from './forecast.js';

export const searchSchema = z.object({
  filter: filterNodeSchema.optional(),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
  sort: z.enum(['CREDIBILITY', 'FOLLOWERS', 'ENGAGEMENT']).default('CREDIBILITY'),
});
export type SearchInput = z.infer<typeof searchSchema>;

const OUTER_ID = sql.raw('influencers.id');

const SORTS = {
  CREDIBILITY: () => sql`${schema.influencers.credibilityScore} desc nulls last`,
  FOLLOWERS: () => sql`(select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID}) desc`,
  ENGAGEMENT: () => sql`(select coalesce(max(a.engagement_rate), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID}) desc`,
};

const publicColumns = {
  id: schema.influencers.id,
  displayName: schema.influencers.displayName,
  countryCode: schema.influencers.countryCode,
  city: schema.influencers.city,
  gender: schema.influencers.gender,
  categories: schema.influencers.categories,
  contentProfile: schema.influencers.contentProfile,
  isVerified: schema.influencers.isVerified,
  credibilityScore: schema.influencers.credibilityScore,
  tier: schema.influencers.tier,
  licenseStatus: schema.influencers.licenseStatus,
  ratePerCampaignNet: schema.influencers.ratePerCampaignNet,
  rateCurrency: schema.influencers.rateCurrency,
  followers: sql<number>`(select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID})`.as('followers'),
  engagementRate: sql<number>`(select coalesce(max(a.engagement_rate), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID})`.as('engagement_rate'),
};

@Injectable()
export class InfluencersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
  ) {}

  /**
   * The follower band a profile falls in, from its largest channel. A follower count outside every
   * configured band returns null: the nearest band would be a guess about a person's size.
   */
  async followerBand(followers: number | null) {
    if (followers === null) return null;
    const bands = await this.settings.get('followerBands');
    const match = bands.find((band) => followers >= band.minFollowers && (band.maxFollowers === null || followers < band.maxFollowers));
    return match ? { name: match.name, labelAr: match.labelAr, minFollowers: match.minFollowers, maxFollowers: match.maxFollowers } : null;
  }

  async search(ctx: BrandContext, input: SearchInput) {
    const visible = eq(schema.influencers.isVisible, true);
    const predicate = input.filter ? compileFilter(input.filter, { brandId: ctx.brandId }) : undefined;
    const where = predicate ? and(visible, predicate) : visible;

    const [rows, [{ count }]] = await Promise.all([
      this.db
        .select(publicColumns)
        .from(schema.influencers)
        .where(where)
        .orderBy(SORTS[input.sort]())
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize),
      this.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers).where(where),
    ]);
    return { items: rows, total: count, page: input.page, pageSize: input.pageSize };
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
      .where(and(eq(schema.influencers.id, id), eq(schema.influencers.isVisible, true)));
    if (!influencer) throw new NotFoundException('Influencer not found');

    const accounts = await this.db
      .select()
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.influencerId, id))
      .orderBy(desc(schema.influencerAccounts.followers));

    const from = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const rows = await this.db
      .select({
        accountId: schema.metricSnapshots.accountId,
        samples: sql<number>`count(*)::int`,
        avgViews: sql<number | null>`round(avg(${schema.metricSnapshots.avgViews}))::int`,
        avgLikes: sql<number | null>`round(avg(${schema.metricSnapshots.avgLikes}))::int`,
        avgComments: sql<number | null>`round(avg(${schema.metricSnapshots.avgComments}))::int`,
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
        windowDays: days,
        samples: stats?.samples ?? 0,
        avgViews: stats?.avgViews ?? null,
        avgLikes: stats?.avgLikes ?? null,
        avgComments: stats?.avgComments ?? null,
      };
    });
  }

  /** Full profile: accounts, 15-day snapshots, 7-day forecast and lookalikes. */
  async detail(ctx: BrandContext, id: string) {
    const [influencer] = await this.db
      .select()
      .from(schema.influencers)
      .where(and(eq(schema.influencers.id, id), eq(schema.influencers.isVisible, true)));
    if (!influencer) throw new NotFoundException('Influencer not found');

    const accounts = await this.db
      .select()
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.influencerId, id))
      .orderBy(desc(schema.influencerAccounts.followers));

    const snapshots = await this.db
      .select({
        accountId: schema.metricSnapshots.accountId,
        day: schema.metricSnapshots.day,
        followers: schema.metricSnapshots.followers,
        avgViews: schema.metricSnapshots.avgViews,
        avgLikes: schema.metricSnapshots.avgLikes,
        avgComments: schema.metricSnapshots.avgComments,
      })
      .from(schema.metricSnapshots)
      .innerJoin(schema.influencerAccounts, eq(schema.influencerAccounts.id, schema.metricSnapshots.accountId))
      .where(eq(schema.influencerAccounts.influencerId, id))
      .orderBy(asc(schema.metricSnapshots.day));

    const charts = accounts.map((account) => {
      const series = snapshots
        .filter((s) => s.accountId === account.id)
        .slice(-15)
        .map((s) => ({ day: s.day, followers: s.followers, avgViews: s.avgViews, avgLikes: s.avgLikes, avgComments: s.avgComments }));
      return { accountId: account.id, platform: account.platform, handle: account.handle, series, forecast: linearForecast(series) };
    });

    const lookalikes = await this.db
      .select({
        id: schema.influencers.id,
        displayName: schema.influencers.displayName,
        credibilityScore: schema.influencers.credibilityScore,
        categories: schema.influencers.categories,
      })
      .from(schema.influencerLookalikes)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.influencerLookalikes.lookalikeInfluencerId))
      .where(eq(schema.influencerLookalikes.influencerId, id));

    const [worked] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(eq(schema.invitations.influencerId, id), eq(schema.campaigns.brandId, ctx.brandId)));

    const largest = accounts.length ? Math.max(...accounts.map((a) => a.followers)) : null;
    return {
      ...influencer,
      accounts,
      charts,
      lookalikes,
      workedWithBrandCampaigns: worked.count,
      followerBand: await this.followerBand(largest),
    };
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
    return { ...row, accounts };
  }

  /** Influencer edits their own profile. Licensing and verification stay platform-controlled. */
  async updateMe(userId: string, patch: Record<string, unknown>) {
    const [row] = await this.db
      .update(schema.influencers)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(schema.influencers.userId, userId))
      .returning();
    if (!row) throw new NotFoundException('No influencer profile for this account');
    return row;
  }
}
