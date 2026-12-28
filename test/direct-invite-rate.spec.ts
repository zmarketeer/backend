import request from 'supertest';
import { and, eq, ne } from 'drizzle-orm';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * A direct invite is the same agreement as a queued one, so it carries the same price.
 *
 * The queue path offers her own posted rate and refuses by name when there is no number to offer. The direct
 * invite (`POST /v1/brand/campaigns/:id/invitations`) wrote `offerNet: null` on a campaign-budget campaign, and
 * nothing downstream read the amount: `acceptInvitation` does not look at it, `agreedAmount` answers null, and
 * `accrue` returns without writing a settlement. She held a valid invitation that owed her nothing, and nothing
 * refused it and nothing recorded it.
 *
 * These cases hold the door to the queue path's two refusals, and the first one holds the money: the amount on
 * the row, and the settlement the acceptance writes from it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

/** A campaign-budget campaign that is open for invitations, which is where a direct invite is allowed. */
async function collectingCampaign(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      budget: 50_000,
      landingUrl: 'https://example.com/landing',
      branchIds: [seed.branchIds[0]],
      paymentModel: 'CAMPAIGN_TOTAL',
    });
  expect(created.status).toBe(201);
  expect(created.body.paymentModel).toBe('CAMPAIGN_TOTAL');
  const submitted = await request(ctx.http())
    .post(`/v1/brand/campaigns/${created.body.id}/status`)
    .set(brand())
    .send({ status: 'AWAITING_APPROVAL' });
  expect(submitted.status).toBe(201);
  const collecting = await request(ctx.http())
    .post(`/v1/brand/campaigns/${created.body.id}/status`)
    .set(brand())
    .send({ status: 'COLLECTING_RESPONSES' });
  expect(collecting.status).toBe(201);
  return created.body.id as string;
}

/** An approved, visible person in the campaign's country, priced the way a profile prices her. */
async function personPriced(rate: number | null, currency: string | null, not: string[] = []) {
  const rows = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    // The campaign's own country: a person elsewhere is refused by the cross-border gate, which is a
    // different rule and a different case.
    .where(
      and(
        eq(schema.influencers.isVisible, true),
        eq(schema.influencers.approvalStatus, 'APPROVED'),
        eq(schema.influencers.countryCode, 'EG'),
      ),
    )
    .limit(12);
  const chosen = rows.find((row) => !not.includes(row.id));
  expect(chosen).toBeDefined();
  await ctx.db
    .update(schema.influencers)
    .set({ ratePerCampaignNet: rate, rateCurrency: currency, hasRate: rate !== null })
    .where(eq(schema.influencers.id, chosen!.id));
  return chosen!.id;
}

const invite = (campaignId: string, influencerIds: string[]) =>
  request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/invitations`).set(brand()).send({ influencerIds, branchId: seed.branchIds[0] });

describe('a direct invite on a campaign-budget campaign', () => {
  it('carries her posted rate, and the acceptance accrues that amount rather than nothing', async () => {
    const campaignId = await collectingCampaign('حملة ميزانية بسعرها');
    const herId = seed.influencerProfileId;
    await ctx.db
      .update(schema.influencers)
      // Under the campaign's 50,000 budget, so the acceptance is about the amount and not about the ceiling.
      .set({ ratePerCampaignNet: 40_000, rateCurrency: 'EGP', hasRate: true })
      .where(eq(schema.influencers.id, herId));

    const sent = await invite(campaignId, [herId]);
    expect(sent.status).toBe(201);
    expect(sent.body.created).toBe(1);
    // The number on the row is the number on her card, not a blank and not the campaign's budget.
    expect(sent.body.invitations[0].offerNet).toBe(40_000);

    const invitationId = sent.body.invitations[0].id as string;
    const accepted = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/accept`)
      .set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(accepted.status).toBe(201);

    const [settlement] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, invitationId));
    // Before the fix this row did not exist: accrue() returned on a null agreement, so an accepted
    // invitation wrote no money and refused nothing.
    expect(settlement).toBeDefined();
    expect(settlement.amount).toBe(40_000);
    expect(settlement.basis).toBe('OFFER_ACCEPTED');
  });

  it('refuses a person with no rate by name, and still invites the rest', async () => {
    const campaignId = await collectingCampaign('حملة ميزانية بلا سعر');
    const noRate = await personPriced(null, null);
    const priced = await personPriced(40_000, 'EGP', [noRate, seed.influencerProfileId]);

    const sent = await invite(campaignId, [noRate, priced]);
    expect(sent.status).toBe(201);
    expect(sent.body.created).toBe(1);
    expect(sent.body.refused).toEqual([
      expect.objectContaining({ influencerId: noRate, reason: 'NO_RATE' }),
    ]);
  });

  it('refuses a rate priced in another currency instead of substituting anything', async () => {
    const campaignId = await collectingCampaign('حملة ميزانية بعملة تانية');
    const otherCurrency = await personPriced(9_000, 'SAR', [seed.influencerProfileId]);

    const sent = await invite(campaignId, [otherCurrency]);
    expect(sent.status).toBe(201);
    expect(sent.body.created).toBe(0);
    expect(sent.body.refused).toEqual([
      expect.objectContaining({ influencerId: otherCurrency, reason: 'RATE_CURRENCY_MISMATCH' }),
    ]);
    // Nothing was written for her: a refusal is not a silent invitation with no amount.
    const rows = await ctx.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.campaignId, campaignId), ne(schema.invitations.influencerId, otherCurrency)));
    expect(rows).toHaveLength(0);
  });
});
