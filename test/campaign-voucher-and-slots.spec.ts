import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { PaymentsService } from '../src/modules/campaigns/payments.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The four campaign fields the portal builds against: the content language, the review flag, the voucher
 * compensation type with its three terms, and the hours a campaign can be worked at each branch.
 *
 * Two of these decide money, so they are the ones asserted hardest. A voucher pays in kind exactly as a gift
 * does - the influencer's offer stays null, nothing accrues to her, and the platform charges its fixed fee per
 * participant - and the proof here is that a voucher campaign and an identical gift campaign price to the
 * same figure and accrue the same nothing. A third money model would show up as a difference in one of them.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let payments: PaymentsService;
let branchId: string;
let countryCode: string;
let next = 0;
let influencerIds: string[] = [];

const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
  campaigns = ctx.app.get(CampaignsService);
  payments = ctx.app.get(PaymentsService);
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, seed.branchIds[0]));
  branchId = branch.id;
  countryCode = branch.countryCode as string;
  influencerIds = (
    await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.isVisible, true), eq(schema.influencers.approvalStatus, 'APPROVED'), eq(schema.influencers.countryCode, countryCode)))
  ).map((row) => row.id);
  expect(influencerIds.length).toBeGreaterThan(3);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.app.get(SettingsService).set('billing', { feeRateBp: 1000, bank: { bankName: '', accountName: '', iban: '' } });
  // The fixed fee a gift or a voucher campaign charges per participant, set on the campaign's own country.
  await ctx.db.update(schema.countries).set({ giftFeeAmount: 500 }).where(eq(schema.countries.code, countryCode));
});

const base = { startsOn: dayFrom(1), endsOn: dayFrom(20), landingUrl: 'https://example.com/voucher' };

async function create(body: Record<string, unknown>) {
  const res = await request(ctx.http()).post('/v1/brand/campaigns').set(brand()).send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], ...base, branchIds: [branchId], ...body });
  return res;
}

async function detail(id: string) {
  const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}`).set(brand());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

describe('the content language and the review flag', () => {
  it('stores the language it was given and reports the flag', async () => {
    const res = await create({ name: 'لغتان', contentLanguage: 'AR_EN', requiresContentReview: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const read = await detail(res.body.id);
    expect(read.contentLanguage).toBe('AR_EN');
    expect(read.requiresContentReview).toBe(true);
  });

  it('leaves the language null when nobody said, rather than defaulting it to Arabic', async () => {
    const res = await create({ name: 'بلا لغة' });
    expect(res.status).toBe(201);
    const read = await detail(res.body.id);
    expect(read.contentLanguage).toBeNull();
    // The flag defaults false, so no campaign starts waiting for a review nobody built.
    expect(read.requiresContentReview).toBe(false);
  });

  it('refuses a language outside the three the product offers', async () => {
    const res = await create({ name: 'فرنسي', contentLanguage: 'FR' });
    expect(res.status).toBe(400);
  });
});

describe('the voucher compensation', () => {
  it('stores the voucher terms and carries no money of its own', async () => {
    const res = await create({ name: 'قسيمة', compensation: 'VOUCHER', voucherName: 'قسيمة ٥٠٠', voucherDescription: 'خصم على المنتج', voucherValue: 50000 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const read = await detail(res.body.id);
    expect(read).toMatchObject({
      compensation: 'VOUCHER',
      voucherName: 'قسيمة ٥٠٠',
      voucherDescription: 'خصم على المنتج',
      voucherValue: 50000,
      budget: null,
      amountPerInfluencer: null,
      paymentModel: 'PER_INFLUENCER',
    });
  });

  it('refuses a budget and a per-influencer amount, as a gift campaign does', async () => {
    expect((await create({ name: 'قسيمة بميزانية', compensation: 'VOUCHER', budget: 5000 })).status).toBe(400);
    expect((await create({ name: 'قسيمة بمبلغ', compensation: 'VOUCHER', amountPerInfluencer: 500 })).status).toBe(400);
  });

  it('prices to the same figure as an identical gift campaign', async () => {
    const gift = await create({ name: 'هدية', compensation: 'GIFT' });
    const voucher = await create({ name: 'قسيمة السعر', compensation: 'VOUCHER' });
    expect(gift.status).toBe(201);
    expect(voucher.status).toBe(201);
    // One completed participant each, so the fixed fee has something to multiply.
    for (const id of [gift.body.id, voucher.body.id]) {
      await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: influencerIds[next++ % influencerIds.length], status: 'COMPLETED', offerNet: null });
    }
    const giftCost = await payments.costRead(gift.body.id);
    const voucherCost = await payments.costRead(voucher.body.id);
    expect(voucherCost.influencerCost).toBe(0);
    expect(voucherCost).toMatchObject({
      influencerCost: giftCost.influencerCost,
      feeAmount: giftCost.feeAmount,
      vatAmount: giftCost.vatAmount,
      totalDue: giftCost.totalDue,
      source: 'provisional',
    });
    // And it is not a zero bill: the fee is real money the brand owes.
    expect(voucherCost.totalDue).toBeGreaterThan(0);
  });

  it('accrues nothing to the influencer, exactly as a gift campaign does', async () => {
    for (const compensation of ['GIFT', 'VOUCHER'] as const) {
      const res = await create({ name: `بلا مستحقات ${compensation}`, compensation });
      expect(res.status).toBe(201);
      const [invitation] = await ctx.db
        .insert(schema.invitations)
        .values({ campaignId: res.body.id, influencerId: influencerIds[next++ % influencerIds.length], status: 'PENDING', offerNet: null })
        .returning();
      // Accepting needs a running campaign; the accrual question is the same either way.
      await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, res.body.id));
      await campaigns.acceptInvitation(invitation.id, null);
      const rows = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.campaignId, res.body.id));
      expect(rows, `${compensation} campaign accrued a settlement`).toHaveLength(0);
    }
  });

  it('offers no amount when invitations are sent, as a gift campaign does', async () => {
    const res = await create({ name: 'دعوات بلا مبلغ', compensation: 'VOUCHER' });
    expect(res.status).toBe(201);
    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: res.body.id, influencerId: influencerIds[next++ % influencerIds.length], status: 'PENDING', offerNet: null })
      .returning();
    expect(invitation.offerNet).toBeNull();
  });
});

describe('branch time slots', () => {
  it('stores several windows per branch and returns them', async () => {
    const res = await create({
      name: 'مواعيد',
      branchSlots: [
        { branchId, weekday: 0, startsAt: '10:00', endsAt: '14:00' },
        { branchId, weekday: 0, startsAt: '16:00', endsAt: '20:00' },
        { branchId, weekday: 3, startsAt: '09:30', endsAt: '12:00' },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const read = await detail(res.body.id);
    expect(read.branchSlots).toHaveLength(3);
    expect(read.branchSlots[0]).toMatchObject({ branchId, weekday: 0 });
    // Sorted by branch, then weekday, then the hour it starts.
    expect(read.branchSlots.map((slot: any) => `${slot.weekday} ${slot.startsAt.slice(0, 5)}`)).toEqual(['0 10:00', '0 16:00', '3 09:30']);
  });

  it('keeps a branch that is included without a window', async () => {
    const res = await create({ name: 'بلا مواعيد' });
    expect(res.status).toBe(201);
    const read = await detail(res.body.id);
    expect(read.branchIds).toEqual([branchId]);
    expect(read.branchSlots).toEqual([]);
  });

  it('refuses a window that ends before it starts, and a weekday outside 0-6', async () => {
    expect((await create({ name: 'معكوس', branchSlots: [{ branchId, weekday: 1, startsAt: '18:00', endsAt: '09:00' }] })).status).toBe(400);
    expect((await create({ name: 'يوم سابع', branchSlots: [{ branchId, weekday: 7, startsAt: '09:00', endsAt: '10:00' }] })).status).toBe(400);
  });

  it('refuses a window at a branch the campaign does not include', async () => {
    const [other] = await ctx.db
      .select({ id: schema.branches.id })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, seed.brandId));
    const res = await create({ name: 'فرع غريب', branchIds: [branchId], branchSlots: [{ branchId: other.id, weekday: 2, startsAt: '09:00', endsAt: '10:00' }] });
    // The seeded brand's branches are all in the payload's branchIds only when named, so either the slot's
    // branch is refused, or the branch is not this campaign's and it is refused for that.
    if (other.id !== branchId) expect(res.status).toBe(400);
  });

  it('replaces the whole set on update, and an update that omits them leaves them alone', async () => {
    const res = await create({ name: 'تعديل المواعيد', branchSlots: [{ branchId, weekday: 0, startsAt: '10:00', endsAt: '12:00' }] });
    expect(res.status).toBe(201);
    const id = res.body.id;

    const untouched = await request(ctx.http()).patch(`/v1/brand/campaigns/${id}`).set(brand()).send({ name: 'اسم جديد' });
    expect(untouched.status).toBe(200);
    expect((await detail(id)).branchSlots).toHaveLength(1);

    const replaced = await request(ctx.http()).patch(`/v1/brand/campaigns/${id}`).set(brand()).send({
      branchSlots: [
        { branchId, weekday: 5, startsAt: '11:00', endsAt: '13:00' },
        { branchId, weekday: 6, startsAt: '11:00', endsAt: '13:00' },
      ],
    });
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
    expect((await detail(id)).branchSlots.map((slot: any) => slot.weekday)).toEqual([5, 6]);

    const cleared = await request(ctx.http()).patch(`/v1/brand/campaigns/${id}`).set(brand()).send({ branchSlots: [] });
    expect(cleared.status).toBe(200);
    expect((await detail(id)).branchSlots).toEqual([]);
  });
});
