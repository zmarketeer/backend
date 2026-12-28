import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The campaign's written brief and the fields its screens read.
 *
 * Two files used to hold this, each booting the application and seeding a database to create campaigns of its
 * own. They are the same subject - what a campaign carries and what an invitation reads off it - so they are one
 * file with one application, and the campaigns one case creates are visible to the next, which is closer to how a
 * brand actually works than two databases that never meet.
 *
 * Nothing was dropped: the brief's cases and the field cases are unchanged, and the seed is the larger of the two
 * so every case has at least the data it had before.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);
const influencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });
const h = brand;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 180_000);
afterAll(async () => {
  await ctx.close();
});

const createCampaign = (overrides: Record<string, unknown> = {}) =>
  request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Brief campaign', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, ...overrides });

async function campaignWithTypes(name: string, types: ('BRANCH_VISIT' | 'DELIVERY_REVIEW' | 'POST_SHARE' | 'POST_PUBLISH')[]) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(h())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing', types });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

describe('the campaign brief', () => {
  it('stores the instructions and the tags, stripping the sigils and dropping duplicates by meaning', async () => {
    const created = await createCampaign({
      contentInstructions: 'صوّري الريل في الفرع.\n\nاذكري المنتج في أول ٣ ثواني.',
      // The same tag twice with different casing, and one with the sigil: one tag, the brand's own casing kept.
      hashtags: ['#Summer', 'summer', 'Launch'],
      mentions: ['@nour', 'Nour', '@ '],
    });
    expect(created.status).toBe(201);

    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(row.contentInstructions).toBe('صوّري الريل في الفرع.\n\nاذكري المنتج في أول ٣ ثواني.');
    // Stored without the sigil: comparing a stripped list is one operation instead of a parse in every reader.
    expect(row.hashtags).toEqual(['Summer', 'Launch']);
    expect(row.mentions).toEqual(['nour']);
  });

  it('answers them on the campaign read, so the brand edits what it wrote', async () => {
    const created = await createCampaign({ contentInstructions: 'بوست واحد', hashtags: ['#عيد'], mentions: ['@zmarketeer'] });
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.contentInstructions).toBe('بوست واحد');
    expect(detail.body.hashtags).toEqual(['عيد']);
    expect(detail.body.mentions).toEqual(['zmarketeer']);
  });

  it('answers them where she decides, on the invitation detail, without copying them onto the invitation', async () => {
    const created = await createCampaign({ contentInstructions: 'ريل ٣٠ ثانية', hashtags: ['#شتاء'], mentions: ['@nour'] });
    expect(created.status).toBe(201);
    // The invitation row is written directly: this spec is about what she reads, not about the invite rules.
    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: created.body.id, influencerId: seed.influencerProfileId, branchId: seed.branchIds[0], status: 'PENDING' })
      .returning();
    expect(invitation).toBeTruthy();

    // She reads it through the campaign, live: the invitation row has no copy of it at all.
    const detail = await request(ctx.http()).get(`/v1/influencer/invitations/${invitation.id}`).set(influencer());
    expect(detail.status).toBe(200);
    expect(detail.body.campaignInstructions).toBe('ريل ٣٠ ثانية');
    expect(detail.body.hashtags).toEqual(['شتاء']);
    expect(detail.body.mentions).toEqual(['nour']);

    // A brand that fixes a typo fixes it for everyone, including anyone added later - the point of not
    // copying it onto the invitation. The invitation row is untouched and her screen reads the new text.
    await ctx.db.update(schema.campaigns).set({ contentInstructions: 'ريل ٤٥ ثانية' }).where(eq(schema.campaigns.id, created.body.id));
    const reread = await request(ctx.http()).get(`/v1/influencer/invitations/${invitation.id}`).set(influencer());
    expect(reread.body.campaignInstructions).toBe('ريل ٤٥ ثانية');
    const [stillNotCopied] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(stillNotCopied).not.toHaveProperty('contentInstructions');
  });
});

describe('campaign fields', () => {
  it('carries the campaign types and filters the list by one', async () => {
    const visit = await campaignWithTypes('حملة زيارة فقط', ['BRANCH_VISIT']);
    const share = await campaignWithTypes('حملة نشر فقط', ['POST_SHARE']);

    const all = await request(ctx.http()).get('/v1/brand/campaigns/search?pageSize=50').set(h());
    expect(all.status).toBe(200);
    const visitRow = all.body.items.find((item: any) => item.id === visit);
    expect(visitRow.types).toEqual(['BRANCH_VISIT']);

    const onlyShare = await request(ctx.http()).get('/v1/brand/campaigns/search?pageSize=50&type=POST_SHARE').set(h());
    expect(onlyShare.status).toBe(200);
    expect(onlyShare.body.items.every((item: any) => item.types.includes('POST_SHARE'))).toBe(true);
    expect(onlyShare.body.items.some((item: any) => item.id === visit)).toBe(false);
    expect(onlyShare.body.items.some((item: any) => item.id === share)).toBe(true);
  });

  it('reports the reach of the previous period, and null when that period has no day', async () => {
    const campaignId = await campaignWithTypes('حملة بمقارنة', ['BRANCH_VISIT']);
    const dayKey = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId, day: dayKey(1), reach: 100, clicks: 1, couponRedemptions: 0, visits: 0 },
      { campaignId, day: dayKey(35), reach: 40, clicks: 0, couponRedemptions: 0, visits: 0 },
    ]);

    const series = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/series?days=30`).set(h());
    expect(series.status).toBe(200);
    expect(series.body.totals.reach).toBe(100);
    expect(series.body.previousReach).toBe(40);

    const empty = await campaignWithTypes('حملة بلا تاريخ', ['BRANCH_VISIT']);
    const none = await request(ctx.http()).get(`/v1/brand/campaigns/${empty}/series?days=30`).set(h());
    expect(none.status).toBe(200);
    expect(none.body.previousReach).toBeNull();

    await ctx.db.delete(schema.campaignDailyMetrics).where(eq(schema.campaignDailyMetrics.campaignId, campaignId));
  });

  it('says impressions and likes are not measured instead of leaving a blank or a zero', async () => {
    const campaignId = await campaignWithTypes('حملة بلا قراءة ظهور', ['BRANCH_VISIT']);
    const dayKey = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    // A day the platform collectors have not read: reach arrives from the branch side, impressions
    // and likes have no source yet.
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId, day: dayKey(2), reach: 300, clicks: 2, couponRedemptions: 0, visits: 0 },
    ]);

    const unmeasured = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/series?days=30`).set(h());
    expect(unmeasured.status).toBe(200);
    expect(unmeasured.body.totals.reach).toBe(300);
    expect(unmeasured.body.totals.impressions).toBeNull();
    expect(unmeasured.body.totals.likes).toBeNull();
    expect(unmeasured.body.metricsNote).toContain('جمع بيانات المنصات');
    expect(unmeasured.body.metricsNote).toContain('الظهور');
    expect(unmeasured.body.metricsNote).toContain('الإعجابات');

    // A campaign with no day at all still says why the two figures are absent.
    const noDays = await campaignWithTypes('حملة بلا أي يوم', ['BRANCH_VISIT']);
    const none = await request(ctx.http()).get(`/v1/brand/campaigns/${noDays}/series?days=30`).set(h());
    expect(none.status).toBe(200);
    expect(none.body.totals).toBeNull();
    expect(none.body.metricsNote).toContain('جمع بيانات المنصات');

    // Once a reading exists the note goes away: the number is the whole statement.
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId, day: dayKey(3), reach: 0, clicks: 0, couponRedemptions: 0, visits: 0, impressions: 500, likes: 20 },
    ]);
    const measured = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/series?days=30`).set(h());
    expect(measured.body.totals.impressions).toBe(500);
    expect(measured.body.totals.likes).toBe(20);
    expect(measured.body.metricsNote).toBeNull();

    // Only one of the two read: the note names that one and leaves the other alone.
    const halfCampaign = await campaignWithTypes('حملة بقراءة ظهور فقط', ['BRANCH_VISIT']);
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId: halfCampaign, day: dayKey(4), reach: 0, clicks: 0, couponRedemptions: 0, visits: 0, impressions: 10 },
    ]);
    const half = await request(ctx.http()).get(`/v1/brand/campaigns/${halfCampaign}/series?days=30`).set(h());
    expect(half.body.totals.impressions).toBe(10);
    expect(half.body.totals.likes).toBeNull();
    expect(half.body.metricsNote).toContain('الإعجابات');
    expect(half.body.metricsNote).not.toContain('الظهور');

    await ctx.db.delete(schema.campaignDailyMetrics).where(eq(schema.campaignDailyMetrics.campaignId, halfCampaign));

    await ctx.db.delete(schema.campaignDailyMetrics).where(eq(schema.campaignDailyMetrics.campaignId, campaignId));
  });
});
