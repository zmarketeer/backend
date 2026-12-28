import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Her price is in the campaign's currency, or the invitation says it cannot price her.
 *
 * The offer used to be built by filtering her rates to the campaign's currency and, when nothing matched, quietly
 * substituting the campaign's own per-influencer amount. Two different situations were answered identically: an
 * influencer who has not priced this post type at all, and one whose rate exists in another currency. The first is a
 * legitimate offer - the brand set that price. The second is a money surface stating something false: the offer looks
 * normal, and it is not her number.
 *
 * So the mismatch refuses by name. "We could not price you, so we priced you as the default" is worse than "we cannot
 * price you yet", because the first asks her to accept a figure nobody chose for her.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.db.delete(schema.influencerRates);
});

/** A campaign on one branch, collecting responses, with a single post type so a rate can be matched to it. */
async function campaignWithOnePostType() {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name: `rate-${Math.random().toString(36).slice(2, 8)}`,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      // A fixed-amount campaign carries no budget: the two are different ways of pricing, and the schema refuses
      // both at once.
      branchIds: [seed.branchIds[0]],
      // PER_INFLUENCER is the model that prices each person, which is the only path where her own rate is read.
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: 7_000,
    });
  expect(created.status, String(created.text).slice(0, 300)).toBe(201);
  const campaignId = created.body.id as string;
  const activated = await request(ctx.http()).post(`/v1/admin/campaigns/${campaignId}/status`).set(platform()).send({ status: 'COLLECTING_RESPONSES' });
  expect(activated.status).toBe(201);
  const types = await ctx.db.select().from(schema.campaignTypes).limit(1);
  await ctx.db.insert(schema.campaignTypes).values({ campaignId, type: types[0]?.type ?? 'POST' });
  return { campaignId, type: types[0]?.type ?? 'POST', currency: created.body.currency as string };
}

const invite = (campaignId: string) =>
  request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/invitations`).set(brand()).send({ influencerIds: [seed.influencerProfileId] });

describe('an influencer whose rate is in another currency', () => {
  it('is refused by name instead of being offered the campaign default', async () => {
    const { campaignId, type, currency } = await campaignWithOnePostType();
    // Her rate exists, in a currency the campaign is not priced in.
    const other = currency === 'EGP' ? 'SAR' : 'EGP';
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: type as never, currency: other, amountNet: 9_000 });

    const res = await invite(campaignId);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('INFLUENCER_RATE_CURRENCY_MISMATCH');
    // The refusal names both currencies, because "cannot price you" is only useful if it says why.
    expect(JSON.stringify(res.body)).toContain(other);
    expect(JSON.stringify(res.body)).toContain(currency);
  });

  it('is offered the campaign amount when she has not priced this type at all', async () => {
    const { campaignId } = await campaignWithOnePostType();
    // No rate row at all: this is the case the fallback is for, and it must keep working.
    const res = await invite(campaignId);
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(res.body.created).toBe(1);
  });
});
