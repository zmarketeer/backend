import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The third door: an invitation that owes her nothing cannot be accepted.
 *
 * The brand's approval door refuses a counter with no offer behind it (`NO_OFFER_TO_COUNTER`) and the top-up
 * door refuses a late row with no price (`LATE_ROW_HAS_NO_PRICE`). Acceptance read the status and the two
 * clocks and never the amount, so a cash invitation stored with `offerNet: null` - every row written before
 * 57a0905 priced a direct invite - completed an agreement worth nothing: `accrue` answered null and returned
 * without refusing, so no settlement was written and nothing said so. She had agreed to do the work for free.
 *
 * These cases hold the door shut, and hold it shut only for cash: a gift or voucher campaign offers no amount
 * on purpose, and refusing that acceptance would break the flow it was designed for.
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

/** A campaign-budget cash campaign that is open for answers, which is where an acceptance is allowed. */
async function collectingCampaign(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({
      name,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      budget: 50_000,
      landingUrl: 'https://example.com/landing',
      branchIds: [seed.branchIds[0]],
      paymentModel: 'CAMPAIGN_TOTAL',
    });
  expect(created.status).toBe(201);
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

/** An invitation written straight to the table, the shape the pre-fix door produced. */
async function pricelessInvitation(campaignId: string, influencerId: string) {
  const [row] = await ctx.db
    .insert(schema.invitations)
    .values({
      campaignId,
      influencerId,
      branchId: seed.branchIds[0],
      status: 'PENDING',
      offerNet: null,
      offerSource: 'NONE',
      expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
    })
    .returning();
  return row;
}

const accept = (invitationId: string) =>
  request(ctx.http())
    .post(`/v1/influencer/invitations/${invitationId}/accept`)
    .set({ Authorization: `Bearer ${seed.influencerToken}` });

describe('an invitation that carries no amount', () => {
  it('refuses a cash campaign by name, and writes no agreement and no settlement', async () => {
    const campaignId = await collectingCampaign('حملة بلا مبلغ على الدعوة');
    const invitation = await pricelessInvitation(campaignId, seed.influencerProfileId);

    const refused = await accept(invitation.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('INVITATION_HAS_NO_AMOUNT');
    // The message says what is wrong and who can fix it, rather than a generic failure.
    expect(refused.body.message).toContain('من غير مبلغ');

    // Nothing moved: not the agreement, not the clock, not the ledger.
    const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(after.status).toBe('PENDING');
    expect(after.acceptedAt).toBeNull();
    const settlements = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, invitation.id));
    expect(settlements).toHaveLength(0);
  });

  it('still accepts a gift campaign with no amount, because in kind is the value', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({
        name: 'حملة هدايا بلا مبلغ',
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        landingUrl: 'https://example.com/landing',
        branchIds: [seed.branchIds[0]],
        // In kind: no payment model and no amount, which is what a gift campaign is.
        compensation: 'GIFT',
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // Acceptance needs a running campaign; the amount question is the same either way.
    await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, created.body.id));
    const invitation = await pricelessInvitation(created.body.id, seed.influencerProfileId);

    const accepted = await accept(invitation.id);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(after.status).toBe('COMPLETED');
    // The gift is the value: an accepted gift agreement accrues no money, which is the existing rule and not
    // something this refusal is allowed to change.
    const settlements = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, invitation.id));
    expect(settlements).toHaveLength(0);
  });
});
