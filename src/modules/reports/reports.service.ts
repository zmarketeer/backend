import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { SettingsService } from '../platform/settings.service.js';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { seriesSourceOf } from '../../common/series-source.js';

/** The default the settings schema carries for lists; the stored number is what the report draws. */
export const LEADERBOARD_LIMIT = 20;

@Injectable()
export class ReportsService {
  constructor(@Inject(DB) private readonly db: Db, private readonly settings: SettingsService) {}

  /** Campaign report: KPIs, daily series, influencer leaderboard and before/after brand snapshots. */
  async campaign(ctx: BrandContext, campaignId: string) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');

    const daily = await this.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(eq(schema.campaignDailyMetrics.campaignId, campaignId))
      .orderBy(schema.campaignDailyMetrics.day);

    // A campaign with no reading at all has no figures, and the screen must say so rather than print a row of
    // zeros: zero is a measurement - it says the campaign reached nobody - and a campaign nobody has read yet
    // is not the same claim. So the totals are null until at least one day exists, and a day that exists with
    // a zero in it still sums to a real zero.
    const totals = daily.length
      ? daily.reduce(
          (acc, row) => ({
            reach: acc.reach + row.reach,
            clicks: acc.clicks + row.clicks,
            couponRedemptions: acc.couponRedemptions + row.couponRedemptions,
            visits: acc.visits + row.visits,
          }),
          { reach: 0, clicks: 0, couponRedemptions: 0, visits: 0 },
        )
      : null;

    // The funnel counts both axes. An invitation that was agreed and then booked appears once under
    // the agreement it reached and once under the stage of the work it started, because those are two
    // separate facts and neither one implies the other.
    const stageRows = await this.db
      .select({
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        count: sql<number>`count(*)::int`,
      })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, campaignId))
      .groupBy(schema.invitations.status, schema.invitations.executionStatus);
    const stageCounts = new Map<string, number>();
    for (const row of stageRows) {
      stageCounts.set(row.status, (stageCounts.get(row.status) ?? 0) + row.count);
      if (row.executionStatus !== 'NOT_BOOKED') {
        stageCounts.set(row.executionStatus, (stageCounts.get(row.executionStatus) ?? 0) + row.count);
      }
    }
    const funnel = [...stageCounts].map(([status, count]) => ({ status, count }));

    const topInfluencers = await this.topInfluencers(campaignId);

    const snapshots = await this.db
      .select()
      .from(schema.brandSnapshots)
      .where(eq(schema.brandSnapshots.campaignId, campaignId));

    return {
      campaign: { id: campaign.id, name: campaign.name, status: campaign.status, currency: campaign.currency, budget: campaign.budget },
      kpis: {
        ...(totals ?? { reach: null, clicks: null, couponRedemptions: null, visits: null }),
        // A rate over a denominator nobody measured is not zero, it is nothing: there is no fraction to
        // report. Zero reach is a real zero and has no rate either, which is why both cases are null.
        ctr: totals && totals.reach > 0 ? Number((totals.clicks / totals.reach).toFixed(4)) : null,
        redemptionRate: totals && totals.visits > 0 ? Number((totals.couponRedemptions / totals.visits).toFixed(4)) : null,
      },
      funnel,
      // The report's headline figures and its chart are the same rows, so the report says where they came from once,
      // for the whole window, beside the per-day label each row carries. Null when there are no rows: a campaign
      // nobody has read is not a demo, and it is not a measurement either.
      seriesSource: seriesSourceOf(daily),
      daily,
      topInfluencers,
      brandSnapshots: {
        before: snapshots.find((s) => s.kind === 'BEFORE') ?? null,
        after: snapshots.find((s) => s.kind === 'AFTER') ?? null,
      },
    };
  }

  /**
   * The campaign's top influencers by approved coverage, with the campaign's own influencer count beside
   * them so a short list reads as a short list rather than as the whole campaign.
   *
   * One method, because two routes return this ranking now - the brand report and the admin campaign
   * detail - and two copies of the query would drift into two answers to the same question.
   */
  async topInfluencers(campaignId: string) {
    const limit = (await this.settings.get('lists')).pageSize;
    const items = await this.db
      .select({
        influencerId: schema.influencers.id,
        displayName: schema.influencers.displayName,
        approvedCoverages: sql<number>`count(${schema.coverages.id})::int`,
        platforms: sql<string[]>`array_remove(array_agg(distinct ${schema.coverages.platform}::text), null)`,
        // How many times her tracking link was opened for this campaign. Summed across her invitations,
        // because a campaign can carry more than one for her, and read from the invitation's own column
        // rather than re-derived: the click is counted once, when it happens. Read in a subquery rather
        // than off the joined rows: the coverage join fans one row out per deliverable, so a sum over it
        // would count the same click once per coverage she has.
        clicks: sql<number>`(
          select coalesce(sum(${sql.identifier('clicked')}.clicks), 0)::int
          from ${schema.invitations} ${sql.identifier('clicked')}
          where ${sql.identifier('clicked')}.campaign_id = ${campaignId}
            and ${sql.identifier('clicked')}.influencer_id = ${schema.influencers.id}
        )`,
      })
      .from(schema.invitations)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .leftJoin(schema.coverages, and(eq(schema.coverages.invitationId, schema.invitations.id), eq(schema.coverages.status, 'APPROVED')))
      .where(eq(schema.invitations.campaignId, campaignId))
      .groupBy(schema.influencers.id, schema.influencers.displayName)
      .orderBy(desc(sql`count(${schema.coverages.id})`))
      .limit(limit);
    const [{ count: total }] = await this.db
      .select({ count: sql<number>`count(distinct ${schema.invitations.influencerId})::int` })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, campaignId));
    return { items, total, limit };
  }
}
