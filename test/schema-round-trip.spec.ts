import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { receiptMethodSchema } from '../src/modules/campaigns/payments.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { describeFindings, roundTrip, type RoundTripEntity } from './round-trip.js';

/**
 * The round trip: every field a caller can send is sent, read back, and compared.
 *
 * Two files held this - the campaign's own fields, and the money a brand files (a payment and a top-up, one
 * entity per method). They are the same harness against the same database, so they are one file with one
 * application. The seed is the larger of the two, so nothing has less data than it had before.
 *
 * The class this catches is the one that cost three fields in one evening: a field the API accepts, the
 * service never writes, and nobody sees until someone types into it and it vanishes.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let next = 0;
let influencerIds: string[] = [];
let branchId: string;

const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

afterAll(async () => {
  await ctx.close();
});


beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 16);
  campaigns = ctx.app.get(CampaignsService);
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, seed.branchIds[0]));
  branchId = branch.id;
  // The campaign's country decides who may be invited: a late addition from another country is refused,
  // and that refusal would read as a broken fixture rather than as anything about a field.
  influencerIds = (
    await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(
        and(
          eq(schema.influencers.isVisible, true),
          eq(schema.influencers.approvalStatus, 'APPROVED'),
          eq(schema.influencers.countryCode, branch.countryCode as string),
        ),
      )
  ).map((row) => row.id);
  expect(influencerIds.length).toBeGreaterThan(4);
}, 180_000);



beforeEach(async () => {
  // A transfer needs an account to transfer to, or the submit refuses before it looks at any field.
  await ctx.app.get(SettingsService).set('billing', {
    feeRateBp: 1000,
    bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' },
  });
});

/** A campaign sitting where a payment can be filed: through approval, with one agreed line behind it. */
async function payableCampaign(name: string): Promise<string> {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/round-trip' });
  expect(created.status, `fixture: campaign create ${JSON.stringify(created.body)}`).toBe(201);
  const id = created.body.id as string;
  const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
  expect(moved.status, `fixture: campaign submit ${JSON.stringify(moved.body)}`).toBe(201);
  await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: influencerIds[next++ % influencerIds.length], status: 'COMPLETED', offerNet: 40000 });
  return id;
}

/** A running campaign with one participant added late who has agreed: the state a top-up is filed from. */
async function topupCampaign(name: string): Promise<string> {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name,
      status: 'ACTIVE',
      currency: 'EGP',
      budget: 10_000,
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: 500,
    })
    .returning();
  await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId });
  const influencerId = influencerIds[next++ % influencerIds.length];
  const added = await request(ctx.http())
    .post(`/v1/brand/campaigns/${campaign.id}/invitations`)
    .set(brand())
    .send({ influencerIds: [influencerId], lateAddition: true });
  expect(added.status, `fixture: late addition ${JSON.stringify(added.body)}`).toBe(201);
  const [invitation] = await ctx.db
    .select()
    .from(schema.invitations)
    .where(and(eq(schema.invitations.campaignId, campaign.id), eq(schema.invitations.influencerId, influencerId)));
  await campaigns.acceptInvitation(invitation.id, null);
  return campaign.id;
}

/** The payment as the admin's review screen reads it, which is where the funding facts have to survive. */
async function readPayment(id: string) {
  const res = await request(ctx.http()).get(`/v1/admin/payments/${id}`).set(admin());
  if (res.status !== 200) throw new Error(`fixture: admin payment read answered ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/** No update path exists for a payment: a filed receipt is corrected by rejecting it, never by patching it. */
const noUpdate = async () => ({ status: 0, body: null });

const campaignPayment = (label: string, method: Record<string, unknown>, fields: string[]): RoundTripEntity => ({
  name: label,
  base: { receiptKey: 'receipts/rt-bank.pdf', ...method },
  createFields: fields,
  updateFields: [],
  create: async (payload) => {
    const campaignId = await payableCampaign(`${label} ${Math.random().toString(36).slice(2, 8)}`);
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/payment`).set(brand()).send(payload);
    return { status: res.status, body: res.body };
  },
  read: readPayment,
  patch: noUpdate,
});

const topupPayment = (label: string, method: Record<string, unknown>, fields: string[]): RoundTripEntity => ({
  name: label,
  base: { receiptKey: 'receipts/rt-topup.pdf', reference: 'rt-topup-reference', ...method },
  createFields: fields,
  updateFields: [],
  create: async (payload) => {
    const campaignId = await topupCampaign(`${label} ${Math.random().toString(36).slice(2, 8)}`);
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/topup`).set(brand()).send(payload);
    return { status: res.status, body: res.body };
  },
  read: readPayment,
  patch: noUpdate,
});

// The three ways money arrives. The receipt and the reference travel on all three; the address and the
// wallet number travel only with their own method, because the schema refuses a row that carries the
// wrong method's facts - a refusal that is correct and must not be read as a miss.
const CAMPAIGN_PAYMENTS: RoundTripEntity[] = [
  campaignPayment('campaign payment (bank transfer)', { method: 'TRANSFER' }, ['receiptKey', 'reference']),
  campaignPayment('campaign payment (instapay)', { method: 'INSTAPAY', instapayAddress: 'brand@instapay.example' }, ['receiptKey', 'reference', 'instapayAddress']),
  campaignPayment('campaign payment (wallet)', { method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' }, [
    'receiptKey',
    'reference',
    'walletPhone',
  ]),
];

const TOPUPS: RoundTripEntity[] = [
  topupPayment('top-up (bank transfer)', { method: 'TRANSFER' }, ['receiptKey', 'reference']),
  topupPayment('top-up (instapay)', { method: 'INSTAPAY', instapayAddress: 'brand@instapay.example' }, ['receiptKey', 'reference', 'instapayAddress']),
  topupPayment('top-up (wallet)', { method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' }, [
    'receiptKey',
    'reference',
    'walletPhone',
  ]),
];

/**
 * Every method the API accepts must have a top-up round trip.
 *
 * This is the guard for the shape of the defect this file found: a method the route accepts and the
 * service has no storage branch for. Adding a fourth value to the enum without an entity here fails by
 * name, instead of shipping a row that accepts a fact and keeps none of it.
 */

const campaign: RoundTripEntity = {
  name: 'campaign',
  base: {
    name: 'Round trip campaign',
    startsOn: dayFrom(2),
    endsOn: dayFrom(20),
    budget: 40_000,
    landingUrl: 'https://example.com/round-trip',
    invitationDeadline: dayFrom(5),
    contentInstructions: 'Show the product in daylight',
    hashtags: ['zmk'],
    mentions: ['glowlab'],
    // Required at creation and carried here, not in `createFields`: the harness mutates a field on its own to
    // prove it survives, and a nested list is compared as a whole rather than by mutating one entry.
    deliverables: [{ key: 'rt-story', platform: 'INSTAGRAM', format: 'STORY', quantity: 1 }],
  },
  // Every scalar and list field the create schema accepts. Money terms (paymentModel, compensation,
  // amountPerInfluencer) and deliverables are deliberately create-only, so they belong to the create pass
  // and not the update one.
  createFields: ['name', 'startsOn', 'endsOn', 'budget', 'landingUrl', 'invitationDeadline', 'contentInstructions', 'hashtags', 'mentions'],
  updateFields: ['name', 'startsOn', 'endsOn', 'budget', 'landingUrl', 'invitationDeadline', 'contentInstructions', 'hashtags', 'mentions'],
  create: async (payload) => {
    const res = await request(ctx.http()).post('/v1/brand/campaigns').set(brand()).send(payload);
    return { status: res.status, body: res.body };
  },
  read: async (id) => {
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}`).set(brand());
    return res.body;
  },
  patch: async (id, payload) => {
    const res = await request(ctx.http()).patch(`/v1/brand/campaigns/${id}`).set(brand()).send(payload);
    return { status: res.status, body: res.body };
  },
};

describe('every campaign field survives its round trip', () => {
  it('persists what creation accepted, and returns it on read', async () => {
    const findings = await roundTrip({ ...campaign, updateFields: [] });
    expect(findings, describeFindings('campaign create', findings)).toEqual([]);
  }, 60_000);

  it('persists what an update accepted, and returns it on read', async () => {
    const findings = await roundTrip({ ...campaign, createFields: [] });
    expect(findings, describeFindings('campaign update', findings)).toEqual([]);
  }, 120_000);
});

describe('every receipt method is round-tripped', () => {
  it('has a top-up entity for each value of the enum', () => {
    const covered = new Set(TOPUPS.map((entity) => entity.base.method as string));
    expect(receiptMethodSchema.options.filter((method) => !covered.has(method))).toEqual([]);
  });
});

/**
 * A fixture that cannot file a payment is not a field that failed to persist.
 *
 * Asserted first and by name, so a broken fixture is never reported as a miss: that mistake would send
 * someone hunting a bug in the write path that does not exist.
 */
describe('the payments fixtures can file a payment at all', () => {
  for (const entity of [...CAMPAIGN_PAYMENTS, ...TOPUPS]) {
    it(`${entity.name} accepts its base payload`, async () => {
      const created = await entity.create(entity.base);
      expect(created.status, `fixture refused: ${JSON.stringify(created.body)}`).toBe(201);
      const read = await entity.read(created.body.id);
      // The method decides which branch of the admin screen draws this row, so it is part of the fixture.
      expect(read.fundingSource).toBe(entity.base.method);
    }, 120_000);
  }
});

describe('a campaign payment keeps every fact the brand filed', () => {
  for (const entity of CAMPAIGN_PAYMENTS) {
    it(`${entity.name}: every field survives`, async () => {
      const findings = await roundTrip(entity);
      expect(findings, describeFindings(entity.name, findings)).toEqual([]);
    }, 180_000);
  }
});

describe('a top-up keeps every fact the brand filed', () => {
  for (const entity of TOPUPS) {
    it(`${entity.name}: every field survives`, async () => {
      const findings = await roundTrip(entity);
      expect(findings, describeFindings(entity.name, findings)).toEqual([]);
    }, 180_000);
  }
});
