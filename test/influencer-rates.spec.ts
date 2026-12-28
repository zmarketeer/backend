import { beforeEach } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  // Prices are the subject here, so each case starts from none: a row left by the previous case would be
  // the answer to a question this one did not ask.
  await ctx.db.delete(schema.influencerRates);
  // One country for everyone, so the only thing moving in this file is the price and its currency.
  await ctx.db.update(schema.influencers).set({ countryCode: 'EG' }).where(eq(schema.influencers.isVisible, true));
});

/** A campaign in the brand's own currency, collecting responses, asking for one kind of work. */
async function invitable(overrides: Record<string, unknown> = {}) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name: 'Rate campaign',
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      budget: undefined,
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: 1500,
      types: ['BRANCH_VISIT'],
      landingUrl: 'https://example.com/landing',
      ...overrides,
    });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const submitted = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
  expect(submitted.status).toBe(201);
  const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
  return { id, currency: row.currency as string };
}

const invite = (campaignId: string, body: Record<string, unknown> = {}) =>
  request(ctx.http())
    .post(`/v1/brand/campaigns/${campaignId}/invitations`)
    .set(brand())
    .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0], ...body });

describe('an influencer prices her own work', () => {
  it('offers her posted rate for this campaign\'s post type and currency, over the campaign amount', async () => {
    const { id, currency } = await invitable();
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: 'BRANCH_VISIT', currency, amountNet: 4200 });

    const invited = await invite(id);
    expect(invited.status).toBe(201);
    // Hers, not the campaign's 1500: the number she set is the number the invitation carries.
    expect(invited.body.invitations[0].offerNet).toBe(4200);
  });

  it('refuses by name when she has priced another currency only, instead of substituting the campaign amount', async () => {
    const { id, currency } = await invitable();
    const other = currency === 'EGP' ? 'SAR' : 'EGP';
    // Priced in a currency this campaign is not in. No conversion is done, and the campaign's own amount
    // is not a substitute for her number: an offer that looks normal and is not her price is worse than a
    // refusal that says why. This used to fall back to 1,500 silently.
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: 'BRANCH_VISIT', currency: other, amountNet: 4200 });

    const invited = await invite(id);
    expect(invited.status).toBe(400);
    expect(invited.body.code).toBe('INFLUENCER_RATE_CURRENCY_MISMATCH');
    expect(invited.body.rateCurrency).toBe(other);
    expect(invited.body.campaignCurrency).toBe(currency);
    // Nothing was written for her, so there is no invitation holding a number nobody chose.
    const rows = await ctx.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, id));
    expect(rows).toHaveLength(0);
  });

  it('falls back to the campaign amount when she has posted no rate at all', async () => {
    const { id } = await invitable();
    const invited = await invite(id);
    expect(invited.body.invitations[0].offerNet).toBe(1500);
  });

  it('keeps one price per type per currency, and refuses a second row for the same three', async () => {
    const { currency } = await invitable();
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: 'BRANCH_VISIT', currency, amountNet: 4200 });
    let refused = false;
    try {
      await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: 'BRANCH_VISIT', currency, amountNet: 5000 });
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    // Another type in the same currency is a different price and is allowed.
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: 'POST_SHARE', currency, amountNet: 900 });
    const rows = await ctx.db.select().from(schema.influencerRates).where(eq(schema.influencerRates.influencerId, seed.influencerProfileId));
    expect(rows).toHaveLength(2);
  });

  it('prefills nothing from her profile when the campaign asks for several kinds of work', async () => {
    // Two types, one price each: there is no single rate to prefill from, so the campaign's own amount
    // is used rather than one of hers picked by a guess.
    const { id } = await invitable({ types: ['BRANCH_VISIT', 'POST_SHARE'] });
    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: 'BRANCH_VISIT', currency: row.currency as string, amountNet: 4200 });
    const invited = await invite(id);
    expect(invited.body.invitations[0].offerNet).toBe(1500);
  });

  it('shows the brand her posted rates on her profile', async () => {
    const { currency } = await invitable();
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type: 'BRANCH_VISIT', currency, amountNet: 4200 });
    const detail = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.rates).toEqual([{ type: 'BRANCH_VISIT', currency, amountNet: 4200 }]);
  });
});

describe('her own prices', () => {
  const asHer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

  it('reads back her country\'s currency, not one she could choose', async () => {
    const res = await request(ctx.http()).get('/v1/influencer/me/rates').set(asHer());
    expect(res.status).toBe(200);
    // The seed's influencer is in Egypt, and the currency is read from her country rather than sent.
    expect(res.body.currency).toBe('EGP');
    expect(res.body.rates).toEqual([]);
  });

  it('saves a price in her country\'s currency and ignores a currency in the request', async () => {
    const saved = await request(ctx.http())
      .put('/v1/influencer/me/rates')
      .set(asHer())
      .send({ currency: 'SAR', rates: [{ type: 'BRANCH_VISIT', amountNet: 3000 }] });
    expect(saved.status).toBe(200);
    expect(saved.body.currency).toBe('EGP');
    expect(saved.body.rates).toEqual([{ type: 'BRANCH_VISIT', amountNet: 3000 }]);
    const [row] = await ctx.db.select().from(schema.influencerRates).where(eq(schema.influencerRates.influencerId, seed.influencerProfileId));
    expect(row.currency).toBe('EGP');
  });

  it('removes a price when the amount is null rather than storing zero', async () => {
    await request(ctx.http()).put('/v1/influencer/me/rates').set(asHer()).send({ rates: [{ type: 'BRANCH_VISIT', amountNet: 3000 }] });
    const cleared = await request(ctx.http()).put('/v1/influencer/me/rates').set(asHer()).send({ rates: [{ type: 'BRANCH_VISIT', amountNet: null }] });
    expect(cleared.status).toBe(200);
    expect(cleared.body.rates).toEqual([]);
    const rows = await ctx.db.select().from(schema.influencerRates).where(eq(schema.influencerRates.influencerId, seed.influencerProfileId));
    expect(rows).toHaveLength(0);
  });

  it('refuses to write a price when her profile has no country', async () => {
    await ctx.db.update(schema.influencers).set({ countryCode: null }).where(eq(schema.influencers.id, seed.influencerProfileId));
    const refused = await request(ctx.http()).put('/v1/influencer/me/rates').set(asHer()).send({ rates: [{ type: 'BRANCH_VISIT', amountNet: 3000 }] });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('COUNTRY_NOT_SET');
    // Nothing was written: a rate with no currency is not a rate.
    const rows = await ctx.db.select().from(schema.influencerRates).where(eq(schema.influencerRates.influencerId, seed.influencerProfileId));
    expect(rows).toHaveLength(0);
  });
});
