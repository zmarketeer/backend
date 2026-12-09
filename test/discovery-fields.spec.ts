import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Two fields the discovery rail was drawing controls for and the API did not carry: the formats a
 * profile publishes in, as something a search can filter on, and the views figure the card prints.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const search = (body: unknown) => request(ctx.http()).post('/v1/brand/influencers/search').set(h()).send(body as never);

describe('discovery card fields', () => {
  it('offers the content format as a filter field', async () => {
    const res = await request(ctx.http()).get('/v1/brand/influencers/filters').set(h());
    expect(res.status).toBe(200);
    const category = res.body.find((group: any) => group.group === 'category');
    expect(category.fields.map((field: any) => field.field)).toContain('contentProfile');
  });

  it('filters profiles by a content format, and only returns profiles that publish in it', async () => {
    const [profile] = await ctx.db
      .select({ id: schema.influencers.id, contentProfile: schema.influencers.contentProfile })
      .from(schema.influencers)
      .where(eq(schema.influencers.approvalStatus, 'APPROVED'))
      .limit(1);
    const format = (profile.contentProfile as string[])[0];
    expect(format).toBeTruthy();

    const res = await search({ pageSize: 100, filter: { type: 'condition', field: 'contentProfile', op: 'eq', value: format } });
    expect(res.status).toBe(201);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((item: any) => item.contentProfile.includes(format))).toBe(true);
    // The filter is a filter, not a pass-through: a format no profile carries returns nothing.
    const none = await search({ pageSize: 100, filter: { type: 'condition', field: 'contentProfile', op: 'eq', value: 'NOT_A_FORMAT' } });
    expect(none.status).toBe(201);
    expect(none.body.items).toHaveLength(0);
  });

  it('carries the views figure on the card, from the channel that has the most', async () => {
    const [account] = await ctx.db
      .select({ influencerId: schema.influencerAccounts.influencerId })
      .from(schema.influencerAccounts)
      .limit(1);
    const snapshots = await ctx.db
      .select({ avgViews: schema.metricSnapshots.avgViews })
      .from(schema.metricSnapshots)
      .innerJoin(schema.influencerAccounts, eq(schema.influencerAccounts.id, schema.metricSnapshots.accountId))
      .where(eq(schema.influencerAccounts.influencerId, account.influencerId));
    const expected = Math.max(...snapshots.map((row) => row.avgViews ?? 0));
    expect(expected).toBeGreaterThan(0);

    const res = await search({ pageSize: 100 });
    const card = res.body.items.find((item: any) => item.id === account.influencerId);
    expect(card).toBeDefined();
    expect(card.views).toBe(expected);
  });

  it('leaves views null for a profile whose channels were never read, rather than printing a zero', async () => {
    const [influencer] = await ctx.db
      .insert(schema.influencers)
      .values({
        displayName: 'بلا قراءة',
        countryCode: 'EG',
        city: 'الجيزة',
        gender: 'FEMALE',
        categories: ['BEAUTY'],
        contentProfile: ['REEL'],
        credibilityScore: 50,
        approvalStatus: 'APPROVED',
        isVisible: true,
      } as never)
      .returning({ id: schema.influencers.id });

    const res = await search({ pageSize: 100 });
    const card = res.body.items.find((item: any) => item.id === influencer.id);
    expect(card).toBeDefined();
    expect(card.views).toBeNull();

    await ctx.db.delete(schema.influencers).where(eq(schema.influencers.id, influencer.id));
  });
});
