import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createTestApp, dayFrom, seededContext, type TestCtx } from './helpers.js';

/**
 * What a withdrawal rail charges, and what the person is told before she agrees to it.
 *
 * Withdrawals are free today, so the interesting cases are the ones where that stops being true: the fee a row says
 * it charged (a snapshot, not today's price), a fee that moved between the quote and the confirm, and an amount so
 * small the fee would leave nothing. The default is zero - a rail nobody has priced is free, and zero is a number a
 * screen can print rather than a gap it has to interpret.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let ownerUserId: string;
let adminUserId: string;

const influencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

/** One payable settlement for her, so the wallet has something to withdraw. */
async function balance(amount = 5_000) {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `fee-${Math.random().toString(36).slice(2, 8)}`,
      currency: 'EGP',
      budget: 1_000_000,
      status: 'ACTIVE',
      startsOn: dayFrom(-10),
      endsOn: dayFrom(-4),
    })
    .returning();
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId: campaign.id, influencerId: seed.influencerProfileId, status: 'COMPLETED', executionStatus: 'CHECKED_IN', offerNet: amount })
    .returning();
  await ctx.db.insert(schema.settlements).values({
    campaignId: campaign.id,
    invitationId: invitation.id,
    influencerId: seed.influencerProfileId,
    brandId: campaign.brandId,
    currency: 'EGP',
    amount,
    basis: 'OFFER_ACCEPTED',
    status: 'PAYABLE',
    paidAmount: 0,
  });
  // Money is only available once the brand has paid the platform for that campaign, which is what makes the
  // remainder payable. A fixture without this row is a wallet that could not exist.
  await ctx.db.insert(schema.campaignPayments).values({
    campaignId: campaign.id,
    amount: 1_100_000,
    budget: 1_000_000,
    currency: campaign.currency,
    feeRateBp: 1000,
    receiptKey: 'receipts/test.pdf',
    status: 'APPROVED',
    submittedByUserId: ownerUserId,
    reviewedByUserId: adminUserId,
    reviewedAt: new Date(),
  });
  await ctx.db.insert(schema.coverages).values({
    invitationId: invitation.id,
    platform: 'INSTAGRAM',
    format: 'POST',
    deliverableKey: 'INSTAGRAM:POST',
    status: 'APPROVED',
    url: 'https://example.com/p',
    reviewedAt: new Date(),
  });
}

const setFee = (method: 'BANK_TRANSFER' | 'INSTAPAY' | 'WALLET', currency: string, feeAmount: number) =>
  ctx.db
    .insert(schema.withdrawalMethodFees)
    .values({ method, currency, feeAmount })
    .onConflictDoUpdate({ target: [schema.withdrawalMethodFees.method, schema.withdrawalMethodFees.currency], set: { feeAmount, updatedAt: new Date() } });

const ask = (body: Record<string, unknown>) =>
  request(ctx.http()).post('/v1/influencer/wallet/withdrawals').set(influencer()).send(body as never);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  const [ownerUser] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  const [adminUser] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
  ownerUserId = ownerUser.id;
  adminUserId = adminUser.id;
}, 180_000);

beforeEach(async () => {
  await ctx.db.delete(schema.influencerPayoutMethods);
  await ctx.db.delete(schema.withdrawals);
  await ctx.db.delete(schema.settlements);
  await ctx.db.delete(schema.campaigns);
  await ctx.db.delete(schema.withdrawalMethodFees);
});

afterAll(async () => {
  await ctx.close();
});

describe('the fee a rail charges', () => {
  it('is zero when nobody has priced the pair, and the wallet says so', async () => {
    await balance();
    const res = await request(ctx.http()).get('/v1/influencer/wallet').set(influencer()).expect(200);
    const egp = res.body.currencies.find((entry: { currency: string }) => entry.currency === 'EGP');
    // A rail with no row is free, not unknown: the screen prints 0 rather than drawing a third case.
    expect(egp.withdrawalFees).toEqual({ BANK_TRANSFER: 0, INSTAPAY: 0, WALLET: 0 });
  });

  it('is the configured amount for the currency being withdrawn, and zero for one that is not', async () => {
    await balance();
    await setFee('INSTAPAY', 'EGP', 15);
    await setFee('INSTAPAY', 'SAR', 4);
    const res = await request(ctx.http()).get('/v1/influencer/wallet').set(influencer()).expect(200);
    const egp = res.body.currencies.find((entry: { currency: string }) => entry.currency === 'EGP');
    // The fee follows the currency being withdrawn, not a single global number: 15 in EGP, and the SAR row is a
    // different price that this wallet's EGP entry must not show.
    expect(egp.withdrawalFees.INSTAPAY).toBe(15);
    expect(egp.withdrawalFees.BANK_TRANSFER).toBe(0);
  });
});

describe('a withdrawal under a fee', () => {
  it('records what it charged as a snapshot, so a later price change cannot rewrite it', async () => {
    await balance();
    await setFee('INSTAPAY', 'EGP', 15);
    const res = await ask({ amount: 1_000, currency: 'EGP', method: 'INSTAPAY', instapayAddress: 'ahmed@instapay' });
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(res.body.feeAmount).toBe(15);

    // The rail's price moves after the request; the request still says what it was charged.
    await setFee('INSTAPAY', 'EGP', 40);
    const [row] = await ctx.db.select().from(schema.withdrawals).where(eq(schema.withdrawals.id, res.body.id));
    expect(row.feeAmount).toBe(15);
    expect(row.amount).toBe(1_000);
  });

  it('refuses a fee that moved between the quote and the confirm, rather than charging the new one', async () => {
    await balance();
    await setFee('WALLET', 'EGP', 25);
    const res = await ask({ amount: 1_000, currency: 'EGP', method: 'WALLET', walletPhone: '01012345678', walletProvider: 'VODAFONE_CASH', expectedFee: 10 });
    expect(res.status).toBe(409);
    expect(res.body.code ?? JSON.stringify(res.body)).toContain('WITHDRAWAL_FEE_CHANGED');
    // Nothing was written: a refused request must not leave a row holding her money.
    const rows = await ctx.db.select().from(schema.withdrawals);
    expect(rows).toHaveLength(0);
  });

  it('accepts a request whose expected fee is the one on the rail', async () => {
    await balance();
    await setFee('WALLET', 'EGP', 25);
    const res = await ask({ amount: 1_000, currency: 'EGP', method: 'WALLET', walletPhone: '01012345678', walletProvider: 'VODAFONE_CASH', expectedFee: 25 });
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(res.body.feeAmount).toBe(25);
  });

  it('refuses an amount the fee would swallow whole', async () => {
    await balance();
    await setFee('BANK_TRANSFER', 'EGP', 600);
    // The platform's floor is 500, so this passes the floor and leaves nothing: the floor alone is not enough.
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' });
    expect(res.status).toBe(409);
    expect(res.body.code ?? JSON.stringify(res.body)).toContain('WITHDRAWAL_NET_NOT_POSITIVE');
    expect((await ctx.db.select().from(schema.withdrawals))).toHaveLength(0);
  });
});
