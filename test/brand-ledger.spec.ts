import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { PaymentsService } from '../src/modules/campaigns/payments.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The brand's wallet.
 *
 * Every case here is about money moving between three rows: the payment the brand made, the settlement
 * rows the campaign consumed, and the wallet entries that say so. The wallet has no balance column, so what
 * these cases pin is that the sum of the entries equals what the brand should be holding, and that the two
 * moves which must happen once - the release at a close, the return at a void - happen once.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let adminUserId: string;
let influencerIds: string[];
let next = 0;

const brand = () => ({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': seed.brandId });
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const wallet = async () => {
  const res = await request(ctx.http()).get('/v1/brand/wallet').set(brand());
  expect(res.status).toBe(200);
  return (
    res.body.currencies.find((row: { currency: string }) => row.currency === 'EGP') ?? {
      currency: 'EGP', received: 0, spent: 0, released: 0, returned: 0, refunded: 0, available: 0,
    }
  );
};

const entries = async (campaignId: string) => {
  const res = await request(ctx.http()).get('/v1/brand/wallet/entries').set(brand());
  expect(res.status).toBe(200);
  return res.body.items.filter((row: { campaignId: string | null }) => row.campaignId === campaignId);
};

const newCampaign = async (budget: number) => {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name: `wallet ${Math.random()}`, status: 'ACTIVE', currency: 'EGP', budget })
    .returning();
  return campaign;
};

const settlement = async (campaignId: string, status: 'ACCRUED' | 'PAYABLE', amount: number) => {
  const influencerId = influencerIds[next++ % influencerIds.length];
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId, status: 'COMPLETED', offerNet: amount })
    .returning();
  const [row] = await ctx.db
    .insert(schema.settlements)
    .values({
      campaignId,
      invitationId: invitation.id,
      influencerId,
      brandId: seed.brandId,
      currency: 'EGP',
      amount,
      basis: 'OFFER_ACCEPTED',
      status,
      ...(status === 'PAYABLE' ? { payableAt: new Date() } : {}),
    })
    .returning();
  return row;
};

/** A payment the brand really made: the budget, the platform's 10% fee on it, and 14% VAT on both. */
const approvedPayment = async (campaignId: string, budget: number, vatRateBp: number | null = null) => {
  const fee = Math.round(budget * 0.1);
  const vat = vatRateBp === null ? null : Math.round((budget + fee) * vatRateBp / 10_000);
  const [payment] = await ctx.db
    .insert(schema.campaignPayments)
    .values({
      campaignId,
      amount: budget + fee + (vat ?? 0),
      budget,
      currency: 'EGP',
      feeRateBp: 1000,
      vatRateBp,
      vatAmount: vat,
      receiptKey: 'k',
      submittedByUserId: adminUserId,
      status: 'APPROVED',
    })
    .returning();
  return payment;
};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  campaigns = ctx.app.get(CampaignsService);
  const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
  adminUserId = user.id;
  influencerIds = (await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers)).map((row) => row.id);
}, 180000);

afterAll(async () => {
  await ctx.close();
});

describe('the wallet at a campaign close', () => {
  it('credits what the campaign never spent, VAT included, and says why', async () => {
    const before = await wallet();
    const campaign = await newCampaign(100_000);
    const payment = await approvedPayment(campaign.id, 100_000, 1400);
    expect(payment.amount).toBe(125_400);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    await settlement(campaign.id, 'ACCRUED', 10_000);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    // 100,000 budget, 20,000 settled, 10,000 still owed: 70,000 unused, the fee on it (8,000) and the VAT
    // that was charged on both (12,320). The VAT term is the one the release never had.
    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({
      unusedBudget: 70_000, feeDifference: 8_000, vatDifference: 12_320, released: 90_320, returned: 0, vatPaid: 15_400,
    });

    const after = await wallet();
    expect(after.released - before.released).toBe(90_320);
    expect(after.available - before.available).toBe(90_320);

    const rows = await entries(campaign.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'RELEASE', direction: 'IN', amount: 90_320, currency: 'EGP' });
    expect(rows[0].reason).toBeTruthy();
  });

  it('returns a voided settlement at the void, and the close does not hand it over twice', async () => {
    const before = await wallet();
    const campaign = await newCampaign(100_000);
    const payment = await approvedPayment(campaign.id, 100_000, 1400);
    const row = await settlement(campaign.id, 'ACCRUED', 10_000);

    const voided = await request(ctx.http()).post(`/v1/admin/settlements/${row.id}/void`).set(admin()).send({ reason: 'لم تحضر' });
    expect(voided.status).toBe(201);

    // The row, the fee charged on it and the VAT on both: everything the brand paid for that row.
    const afterVoid = await wallet();
    expect(afterVoid.returned - before.returned).toBe(12_540);
    expect(afterVoid.available - before.available).toBe(12_540);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    // The campaign consumed nothing, so the brand is owed the whole payment back - 12,540 at the void and
    // the rest at the close. Anything else is the same money counted twice.
    const after = await wallet();
    expect(after.available - before.available).toBe(payment.amount);
    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ returned: 12_540, released: payment.amount - 12_540 });

    const rows = await entries(campaign.id);
    expect(rows.map((row: { kind: string }) => row.kind).sort()).toEqual(['RELEASE', 'RETURN']);
  });

  it('writes nothing for a campaign nobody paid for', async () => {
    const campaign = await newCampaign(100_000);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    expect(await entries(campaign.id)).toHaveLength(0);
    expect(await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id))).toHaveLength(0);
  });
});

describe('the wallet is the sum of its rows', () => {
  it('equals what came in minus what was spent plus what came back', async () => {
    const figures = await wallet();
    const res = await request(ctx.http()).get('/v1/brand/wallet/entries').set(brand());
    const rows = res.body.items as { kind: string; amount: number; currency: string }[];
    const egp = rows.filter((row) => row.currency === 'EGP');
    const sum = (kinds: string[]) => egp.filter((row) => kinds.includes(row.kind)).reduce((total, row) => total + row.amount, 0);
    const expected = sum(['TRANSFER_IN', 'RELEASE', 'RETURN']) - sum(['SPEND', 'REFUND']);
    expect(figures.available).toBe(Math.max(0, expected));
    expect(figures.received).toBe(sum(['TRANSFER_IN']));
    expect(figures.released).toBe(sum(['RELEASE']));
    expect(figures.returned).toBe(sum(['RETURN']));
  });

  it('is per currency and never summed across them', async () => {
    const res = await request(ctx.http()).get('/v1/brand/wallet').set(brand());
    expect(res.status).toBe(200);
    const currencies = res.body.currencies as { currency: string }[];
    expect(new Set(currencies.map((row) => row.currency)).size).toBe(currencies.length);
    expect(res.body.total).toBeUndefined();
  });
});

describe('who may read it', () => {
  it('refuses a brand the caller is not a member of, and refuses a session with no brand', async () => {
    const other = await request(ctx.http()).get('/v1/brand/wallet').set({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': '00000000-0000-4000-8000-000000000000' });
    expect(other.status).toBe(403);
    const none = await request(ctx.http()).get('/v1/brand/wallet').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(none.status).toBe(400);
    const influencer = await request(ctx.http()).get('/v1/brand/wallet').set({ Authorization: `Bearer ${seed.influencerToken}`, 'X-Brand-Id': seed.brandId });
    expect(influencer.status).toBe(403);
  });
});

describe('a payment the platform approves', () => {
  it('puts the money in the wallet and spends it on the campaign in one transaction', async () => {
    const before = await wallet();
    const campaign = await newCampaign(50_000);
    const [payment] = await ctx.db
      .insert(schema.campaignPayments)
      .values({
        campaignId: campaign.id, amount: 55_000, budget: 50_000, currency: 'EGP', feeRateBp: 1000,
        receiptKey: 'k-approve', submittedByUserId: adminUserId, status: 'SUBMITTED',
        // The console verifies the transfer against the bank statement before it can approve, so the row
        // arrives here already verified.
        verifiedByUserId: adminUserId, verifiedAt: new Date(),
      })
      .returning();
    // The campaign is waiting on this payment, which is the state an approval moves to ACTIVE.
    await ctx.db.update(schema.campaigns).set({ status: 'PAID_AWAITING_VERIFICATION' }).where(eq(schema.campaigns.id, campaign.id));
    const payments = ctx.app.get(PaymentsService);
    await payments.review(payment.id, adminUserId, 'APPROVED');

    const after = await wallet();
    // Money in, money committed: the brand's balance does not grow by a payment it has already spent.
    expect(after.received - before.received).toBe(55_000);
    expect(after.spent - before.spent).toBe(55_000);
    expect(after.available - before.available).toBe(0);

    const rows = await entries(campaign.id);
    expect(rows.map((row: { kind: string }) => row.kind).sort()).toEqual(['SPEND', 'TRANSFER_IN']);
    expect(rows.every((row: { amount: number }) => row.amount === 55_000)).toBe(true);
  });
});

describe('the opening balance for payments already approved', () => {
  it('writes one transfer and one spend per payment, and writes nothing on a second run', async () => {
    const campaign = await newCampaign(20_000);
    const [payment] = await ctx.db
      .insert(schema.campaignPayments)
      .values({
        campaignId: campaign.id, amount: 22_000, budget: 20_000, currency: 'EGP', feeRateBp: 1000,
        receiptKey: 'k-open', submittedByUserId: adminUserId, status: 'APPROVED',
        reviewedByUserId: adminUserId, reviewedAt: new Date('2026-12-10T09:00:00Z'),
      })
      .returning();
    // The migration's own two statements, run here as they run on a database that already holds the row.
    const backfill = async () => {
      await ctx.db.execute(sql`
        INSERT INTO brand_ledger_entries (brand_id, currency, kind, amount, campaign_id, payment_id, reason, occurred_at)
        SELECT c.brand_id, p.currency, 'TRANSFER_IN', p.amount, p.campaign_id, p.id, 'opening', coalesce(p.reviewed_at, p.submitted_at)
        FROM campaign_payments p JOIN campaigns c ON c.id = p.campaign_id WHERE p.status = 'APPROVED'
        ON CONFLICT DO NOTHING`);
      await ctx.db.execute(sql`
        INSERT INTO brand_ledger_entries (brand_id, currency, kind, amount, campaign_id, payment_id, reason, occurred_at)
        SELECT c.brand_id, p.currency, 'SPEND', p.amount, p.campaign_id, p.id, 'opening', coalesce(p.reviewed_at, p.submitted_at)
        FROM campaign_payments p JOIN campaigns c ON c.id = p.campaign_id WHERE p.status = 'APPROVED'
        ON CONFLICT DO NOTHING`);
    };
    await backfill();
    const first = await entries(campaign.id);
    await backfill();
    const second = await entries(campaign.id);

    expect(first).toHaveLength(2);
    // A second run of the same migration is a no-op, not a second credit: the unique indexes decide it.
    expect(second).toHaveLength(2);
    expect(second.map((row: { kind: string }) => row.kind).sort()).toEqual(['SPEND', 'TRANSFER_IN']);
    // The date is the payment's own approval time, not the moment the migration ran.
    expect(new Date(second[0].occurredAt).toISOString()).toBe('2026-12-10T09:00:00.000Z');
    expect(payment.id).toBeTruthy();
  });
});

describe('a payment whose budget column is zero', () => {
  it('releases what the payment actually charged, not what its budget column says', async () => {
    const before = await wallet();
    const campaign = await newCampaign(0);
    // The shape production actually holds: budget 0, influencer cost 2,500, fee 250, VAT 385, paid 3,135.
    const [payment] = await ctx.db
      .insert(schema.campaignPayments)
      .values({
        campaignId: campaign.id, amount: 3_135, budget: 0, currency: 'EGP', feeRateBp: 1000,
        vatRateBp: 1400, vatAmount: 385, influencerCost: 2_500, serviceFee: 250,
        receiptKey: 'k-zero', submittedByUserId: adminUserId, status: 'APPROVED',
        reviewedByUserId: adminUserId, reviewedAt: new Date(),
      })
      .returning();

    // Nothing was settled: the whole 3,135 is the brand's again.
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ unusedBudget: 2_500, feeDifference: 250, vatDifference: 385, released: 3_135 });
    // The components add up to the credit, which is what makes the row explainable to a brand.
    expect(release!.unusedBudget + release!.feeDifference + release!.vatDifference).toBe(release!.released);
    const after = await wallet();
    expect(after.released - before.released).toBe(3_135);
    expect(payment.amount).toBe(3_135);
  });

  it('releases nothing extra when the payment was fully spent', async () => {
    const campaign = await newCampaign(0);
    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: campaign.id, amount: 3_135, budget: 0, currency: 'EGP', feeRateBp: 1000,
      vatRateBp: 1400, vatAmount: 385, influencerCost: 2_500, serviceFee: 250,
      receiptKey: 'k-zero2', submittedByUserId: adminUserId, status: 'APPROVED',
      reviewedByUserId: adminUserId, reviewedAt: new Date(),
    });
    await settlement(campaign.id, 'PAYABLE', 2_500);
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ unusedBudget: 0, feeDifference: 0, vatDifference: 0, released: 0 });
  });
});
