import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { SettlementsService } from '../src/modules/campaigns/settlements.service.js';
import { chargeGiftFeeForInvitation, giftFeeChargedFor } from '../src/modules/campaigns/gift-fee.service.js';
import { expireInvitations } from '../src/worker/handlers.js';

/**
 * The gift fee as a ledger row per participant, rather than arithmetic over a count that moves.
 *
 * The point of the table is that exactly-once is provable: the unique index on `invitation_id` refuses a second
 * charge, so two paths reaching the same settled participant cannot each write their own. These cases pin that,
 * the VAT the row carries, and the two ways a participant settles without an agreement - a no-show and an expiry.
 */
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

const setGift = (amount: number | null, vat = { taxRateBp: 1400 as number | null, vatEnabled: true }) =>
  ctx.db
    .update(schema.countries)
    .set({ giftFeeAmount: amount, taxRateBp: vat.taxRateBp, vatEnabled: vat.vatEnabled })
    .where(eq(schema.countries.code, 'EG'));

async function giftCampaign(name: string, participants = 2, compensation: 'GIFT' | 'CASH' = 'GIFT') {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ name, startsOn: dayFrom(1), endsOn: dayFrom(21), compensation, budget: compensation === 'CASH' ? 50000 : undefined, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
  const influencers = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(participants);
  const rows = await ctx.db
    .insert(schema.invitations)
    .values(influencers.map((row) => ({ campaignId: id, influencerId: row.id, status: 'COMPLETED' as const, offerNet: compensation === 'CASH' ? 1000 : null })))
    .returning({ id: schema.invitations.id });
  return { id, invitations: rows.map((row) => row.id) };
}

const charges = (campaignId: string) =>
  ctx.db.select().from(schema.campaignGiftFeeCharges).where(eq(schema.campaignGiftFeeCharges.campaignId, campaignId));

describe('the gift fee ledger', () => {
  it('writes one row per settled participant, with the fee and the VAT on it', async () => {
    await setGift(25000);
    const settings = ctx.app.get(SettingsService);
    const { id, invitations } = await giftCampaign('حملة هدايا بالدفتر');

    // The agreement path: `accrue` returns null for a gift campaign (she is owed nothing) but must still write
    // the platform's fee, because that is the moment the participant settles.
    const settlements = ctx.app.get(SettlementsService);
    // `accrue` runs inside a transaction in production; the handle it takes is the same interface, so the test
    // passes the connection itself rather than opening a second one PGlite would queue behind.
    await settlements.accrue(ctx.db as never, invitations[0]!);

    const written = await charges(id);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ invitationId: invitations[0], amount: 25000, vatAmount: 3500, currency: 'EGP' });
    // And the influencer is owed nothing: the fee is the platform's, not hers.
    const herRows = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.campaignId, id));
    expect(herRows).toHaveLength(0);

    // The second participant, charged directly, sums to the campaign's ledger.
    await chargeGiftFeeForInvitation(ctx.db, invitations[1]!, settings, 'ACCEPTED');
    const total = await giftFeeChargedFor(ctx.db, id);
    expect(total).toMatchObject({ amount: 50000, vatAmount: 7000, participants: 2 });
    // Split by how each participant settled: the ledger records the fact, and which outcome is billable is
    // Ahmed's unanswered question rather than something this code decides.
    expect(total.byOutcome.ACCEPTED).toEqual({ participants: 2, amount: 50000, vatAmount: 7000 });
    expect(total.byOutcome.NO_SHOW).toEqual({ participants: 0, amount: 0, vatAmount: 0 });
  });

  it('cannot charge the same participant twice: the unique index refuses it', async () => {
    await setGift(10000);
    const settings = ctx.app.get(SettingsService);
    const { id, invitations } = await giftCampaign('حملة هدايا مرة واحدة', 1);

    await chargeGiftFeeForInvitation(ctx.db, invitations[0]!, settings, 'ACCEPTED');
    // A second path reaching the same settled participant reports the existing charge rather than writing one.
    await chargeGiftFeeForInvitation(ctx.db, invitations[0]!, settings, 'NO_SHOW');
    expect(await charges(id)).toHaveLength(1);

    // And the database itself refuses a second row, so the guard does not depend on the caller.
    await expect(
      ctx.db.insert(schema.campaignGiftFeeCharges).values({ campaignId: id, invitationId: invitations[0]!, currency: 'EGP', outcome: 'EXPIRED', amount: 10000, vatAmount: 1400 }),
    ).rejects.toThrow();
  });

  it('writes nothing for a cash campaign, whose fee is a percentage of the influencer cost', async () => {
    await setGift(25000);
    const settings = ctx.app.get(SettingsService);
    const { id, invitations } = await giftCampaign('حملة نقدية', 1, 'CASH');
    expect(await chargeGiftFeeForInvitation(ctx.db, invitations[0]!, settings, 'ACCEPTED')).toBeNull();
    expect(await charges(id)).toHaveLength(0);
  });

  it('writes nothing in a country with no gift fee, rather than recording a zero', async () => {
    await setGift(null);
    const settings = ctx.app.get(SettingsService);
    const { id, invitations } = await giftCampaign('حملة هدايا بلا سعر بلد', 1);
    expect(await chargeGiftFeeForInvitation(ctx.db, invitations[0]!, settings, 'ACCEPTED')).toBeNull();
    expect(await charges(id)).toHaveLength(0);
    await setGift(25000);
  });

  it('charges a participant whose invitation expired unanswered', async () => {
    await setGift(25000);
    const { id, invitations } = await giftCampaign('حملة هدايا منتهية', 1);
    // The worker expires it: nobody answered, and that is one of the three moments the value is computed at.
    await ctx.db.update(schema.invitations).set({ status: 'PENDING', expiresAt: new Date(Date.now() - 60_000) }).where(eq(schema.invitations.id, invitations[0]!));
    await expireInvitations(ctx.db, new Date());

    const [row] = await charges(id);
    expect(row).toMatchObject({ invitationId: invitations[0], outcome: 'EXPIRED', amount: 25000, vatAmount: 3500 });
  });
});
