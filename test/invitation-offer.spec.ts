import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The offer is hers, the counter is one, and the brand decides.
 *
 * Ahmed's answer on 2026-12-19: the invitation carries the influencer's own rate from her profile, she accepts or
 * counters it once, and the campaign's creator approves or rejects. So two people in one campaign are offered two
 * different amounts, and a person who cannot be offered a real number is refused by name rather than sent a blank.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const createCampaign = () =>
  request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة أسعار', startsOn: dayFrom(2), endsOn: dayFrom(12), branchIds: [seed.branchIds[0]], budget: 500_000 });

/** Give a person a rate, or take it away, in the campaign's currency. */
const setRate = (influencerId: string, rate: number | null, currency = 'EGP') =>
  ctx.db
    .update(schema.influencers)
    .set({ hasRate: rate !== null, ratePerCampaignNet: rate, rateCurrency: rate === null ? null : currency })
    .where(eq(schema.influencers.id, influencerId));

const twoInfluencers = async (): Promise<[string, string]> => {
  const rows = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(eq(schema.influencers.isVisible, true))
    .limit(2);
  return [rows[0]!.id, rows[1]!.id];
};

const inviteAndRelease = async (influencerIds: string[]) => {
  const created = await createCampaign();
  expect(created.status).toBe(201);
  const queued = await request(ctx.http())
    .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
    .set(brand())
    .send({ invitees: influencerIds.map((influencerId) => ({ influencerId })) });
  expect(queued.status).toBe(200);
  const live = await request(ctx.http()).post(`/v1/admin/campaigns/${created.body.id}/status`).set(platform()).send({ status: 'ACTIVE' });
  expect(live.status).toBe(201);
  return created.body.id as string;
};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  // The demo profiles carry no rate, which is the state the refusals are about: each test sets the ones it needs.
  // They also start in every country the seed has, and a campaign is one country: everyone moves to EG so the
  // only thing these tests vary is the price.
  await ctx.db.update(schema.influencers).set({ hasRate: false, ratePerCampaignNet: null, rateCurrency: null, countryCode: 'EG' });
  // Each test starts with no invitations at all: a person can only carry one live invitation per campaign, and a
  // row left by the test before would make this one's absence look like a bug in the offer.
  await ctx.db.delete(schema.invitations);
});

describe('the offer', () => {
  it('is each person’s own rate, so two invitees are offered two different amounts', async () => {
    const [first, second] = await twoInfluencers();
    await setRate(first, 7_500);
    await setRate(second, 12_000);

    const campaignId = await inviteAndRelease([first, second]);
    const rows = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));
    expect(rows).toHaveLength(2);
    const byInfluencer = new Map(rows.map((row) => [row.influencerId, row.offerNet]));
    expect(byInfluencer.get(first)).toBe(7_500);
    expect(byInfluencer.get(second)).toBe(12_000);
  });

  it('is refused, by name, for a person with no rate, and the rest of the queue still goes', async () => {
    const [withRate, withoutRate] = await twoInfluencers();
    await setRate(withRate, 9_000);

    const campaignId = await inviteAndRelease([withRate, withoutRate]);
    const rows = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.influencerId).toBe(withRate);
  });

  it('is refused for a rate in another currency rather than converted', async () => {
    const [foreign, local] = await twoInfluencers();
    await setRate(foreign, 4_000, 'SAR');
    await setRate(local, 4_000, 'EGP');

    const campaignId = await inviteAndRelease([foreign, local]);
    const rows = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.influencerId).toBe(local);
    // Nothing converted: the SAR rate is nowhere near the EGP offer.
    expect(rows[0]!.offerNet).toBe(4_000);
  });
});

describe('the counter', () => {
  const counter = (campaignId: string, invitationId: string, net: number) =>
    request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/propose-price`).set({ Authorization: `Bearer ${seed.influencerToken}` }).send({ net });

  it('is allowed once and refused the second time', async () => {
    // The counter route is hers, so the invited person has to be the signed-in one: her own profile, her rate.
    await setRate(seed.influencerProfileId, 8_000);
    const campaignId = await inviteAndRelease([seed.influencerProfileId]);
    const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));

    const first = await counter(campaignId, invitation!.id, 10_000);
    expect(first.status).toBeLessThan(300);
    const second = await counter(campaignId, invitation!.id, 11_000);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('COUNTER_OFFER_ALREADY_USED');
  });

  it('goes back to the offered price when the brand rejects it, and she can still accept', async () => {
    await setRate(seed.influencerProfileId, 8_000);
    const campaignId = await inviteAndRelease([seed.influencerProfileId]);
    const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));

    await counter(campaignId, invitation!.id, 10_000);
    const rejected = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations/${invitation!.id}/reject-price`)
      .set(brand())
      .send({ note: 'الميزانية أقل من كده' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe('PENDING');
    // The counter stays on the row as the record of what she asked; the offer is untouched.
    expect(rejected.body.proposedNet).toBe(10_000);
    expect(rejected.body.offerNet).toBe(8_000);

    const accepted = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitation!.id}/accept`)
      .set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(accepted.status).toBeLessThan(300);
  });
});
