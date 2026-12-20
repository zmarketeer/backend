import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { todayInOperatingZone } from '../../common/local-day.js';

/**
 * A metrics row's day is a calendar day in the operating zone, the day the screens read. It used to be the UTC
 * day, so between midnight and two in the morning a click or a visit was written onto yesterday's row - the one
 * the seed had already written - and the day the brand was looking at never moved.
 * Compare against the same source that produced the value: a calendar day beside a calendar day.
 */
function todayIso(): string {
  return todayInOperatingZone();
}

/** The day `days` ago, counted on that same calendar, for a window that ends today. */
function daysAgoIso(days: number): string {
  return todayInOperatingZone(new Date(Date.now() - days * 86_400_000));
}

@Injectable()
export class CampaignMetricsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async series(ctx: BrandContext, id: string, days = 30) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');

    const from = daysAgoIso(days);
    const rows = await this.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, id), gte(schema.campaignDailyMetrics.day, from)))
      .orderBy(asc(schema.campaignDailyMetrics.day));

    const totals = rows.reduce(
      (acc, row) => ({
        reach: acc.reach + row.reach,
        clicks: acc.clicks + row.clicks,
        couponRedemptions: acc.couponRedemptions + row.couponRedemptions,
        visits: acc.visits + row.visits,
      }),
      { reach: 0, clicks: 0, couponRedemptions: 0, visits: 0 },
    );
    const sumReported = (pick: (row: (typeof rows)[number]) => number | null) => {
      const values = rows.map(pick).filter((value): value is number => value !== null);
      return values.length ? values.reduce((a, b) => a + b, 0) : null;
    };
    const reportedImpressions = sumReported((row) => row.impressions);
    const reportedLikes = sumReported((row) => row.likes);
    const metricsNote = this.missingMetricsNote(reportedImpressions, reportedLikes);

    const previousFrom = daysAgoIso(days * 2);
    const [previous] = await this.db
      .select({ reach: sql<number>`coalesce(sum(${schema.campaignDailyMetrics.reach}), 0)::int`, days: sql<number>`count(*)::int` })
      .from(schema.campaignDailyMetrics)
      .where(
        and(
          eq(schema.campaignDailyMetrics.campaignId, id),
          gte(schema.campaignDailyMetrics.day, previousFrom),
          sql`${schema.campaignDailyMetrics.day} < ${from}`,
        ),
      );

    return {
      campaignId: id,
      currency: campaign.currency,
      windowDays: days,
      previousReach: previous && previous.days > 0 ? previous.reach : null,
      days: rows.map((row) => ({
        day: row.day,
        reach: row.reach,
        clicks: row.clicks,
        couponRedemptions: row.couponRedemptions,
        visits: row.visits,
        impressions: row.impressions,
        likes: row.likes,
      })),
      metricsNote,
      totals: rows.length ? { ...totals, impressions: reportedImpressions, likes: reportedLikes } : null,
    };
  }

  private missingMetricsNote(reportedImpressions: number | null, reportedLikes: number | null): string | null {
    const impressionsMissing = reportedImpressions === null;
    const likesMissing = reportedLikes === null;
    if (!impressionsMissing && !likesMissing) return null;
    const subject =
      impressionsMissing && likesMissing
        ? 'لم يُقس الظهور ولا الإعجابات بعد'
        : impressionsMissing
          ? 'لم يُقس الظهور بعد'
          : 'لم تُقس الإعجابات بعد';
    return `${subject}: أرقامها تأتي من جمع بيانات المنصات، ولم يبدأ تشغيله، فلا نعرضها صفرًا.`;
  }

  /** Public tracking redirect: counts the click for the campaign and forwards to the landing page. */
  async track(code: string) {
    const [row] = await this.db
      .select({ invitationId: schema.invitations.id, campaignId: schema.invitations.campaignId, landingUrl: schema.campaigns.landingUrl })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.invitations.trackingCode, code));
    if (!row) throw new NotFoundException('Unknown tracking code');
    await Promise.all([
      this.bumpMetric(row.campaignId, { clicks: 1 }),
      this.db.update(schema.invitations).set({ clicks: sql`${schema.invitations.clicks} + 1` }).where(eq(schema.invitations.id, row.invitationId)),
    ]);
    return { campaignId: row.campaignId, landingUrl: row.landingUrl };
  }

  async bumpMetric(campaignId: string, delta: Partial<{ clicks: number; couponRedemptions: number; visits: number; reach: number }>) {
    const d = todayIso();
    const [existing] = await this.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, campaignId), eq(schema.campaignDailyMetrics.day, d)));
    if (!existing) {
      await this.db.insert(schema.campaignDailyMetrics).values({
        campaignId,
        day: d,
        clicks: delta.clicks ?? 0,
        couponRedemptions: delta.couponRedemptions ?? 0,
        visits: delta.visits ?? 0,
        reach: delta.reach ?? 0,
      });
      return;
    }
    await this.db
      .update(schema.campaignDailyMetrics)
      .set({
        clicks: sql`${schema.campaignDailyMetrics.clicks} + ${delta.clicks ?? 0}`,
        couponRedemptions: sql`${schema.campaignDailyMetrics.couponRedemptions} + ${delta.couponRedemptions ?? 0}`,
        visits: sql`${schema.campaignDailyMetrics.visits} + ${delta.visits ?? 0}`,
        reach: sql`${schema.campaignDailyMetrics.reach} + ${delta.reach ?? 0}`,
      })
      .where(and(eq(schema.campaignDailyMetrics.campaignId, campaignId), eq(schema.campaignDailyMetrics.day, d)));
  }

  /** Coupon redemption recorded at the branch. */
  async redeemCoupon(ctx: BrandContext, code: string) {
    const [invitation] = await this.db
      .select({ id: schema.invitations.id, campaignId: schema.invitations.campaignId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(eq(schema.invitations.couponCode, code), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!invitation) throw new NotFoundException('Unknown coupon');
    await this.bumpMetric(invitation.campaignId, { couponRedemptions: 1 });
    return { campaignId: invitation.campaignId, couponCode: code };
  }
}
