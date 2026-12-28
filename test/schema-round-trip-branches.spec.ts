import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, dayFrom, headers, type TestCtx } from './helpers.js';
import { describeFindings, roundTrip, type RoundTripEntity } from './round-trip.js';

/**
 * The round trip, on the three entities nobody had pointed it at: a branch, an invitation, and the coverage
 * she files against it.
 *
 * Three silent-persistence fields turned up in one evening in the paths we happened to touch, and those three
 * entities are the ones no harness had ever asked. This asks the same question of them: put a distinctive
 * value in through the API, read it back, compare. A field the route accepts and the service never writes
 * fails here by name instead of being found by a person typing into a screen.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

const uniq = () => Math.random().toString(36).slice(2, 8);

/** A campaign that accepts invitations, so an invitation fixture has somewhere to exist. */
async function collectingCampaign(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 60_000, landingUrl: 'https://example.com/rt', branchIds: [seed.branchIds[0]] });
  expect(created.status, `fixture: campaign create ${JSON.stringify(created.body)}`).toBe(201);
  const submitted = await request(ctx.http())
    .post(`/v1/brand/campaigns/${created.body.id}/status`)
    .set(brand())
    .send({ status: 'AWAITING_APPROVAL' });
  expect(submitted.status, `fixture: submit ${JSON.stringify(submitted.body)}`).toBe(201);
  const collecting = await request(ctx.http())
    .post(`/v1/brand/campaigns/${created.body.id}/status`)
    .set(brand())
    .send({ status: 'COLLECTING_RESPONSES' });
  expect(collecting.status, `fixture: collect ${JSON.stringify(collecting.body)}`).toBe(201);
  return created.body.id as string;
}

/** One approved, visible person in the campaign's country, priced so an invitation carries a number. */
async function inviteable() {
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, seed.branchIds[0]));
  const [person] = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(
      and(
        eq(schema.influencers.isVisible, true),
        eq(schema.influencers.approvalStatus, 'APPROVED'),
        eq(schema.influencers.countryCode, branch.countryCode as string),
      ),
    )
    .limit(1);
  await ctx.db
    .update(schema.influencers)
    .set({ ratePerCampaignNet: 5_000, rateCurrency: 'EGP', hasRate: true })
    .where(eq(schema.influencers.id, person.id));
  return { influencerId: person.id, branchId: branch.id };
}

const branch: RoundTripEntity = {
  name: 'branch',
  base: { name: `rt-branch-${uniq()}`, countryCode: 'EG', city: 'Cairo', address: 'rt 12 شارع', phone: '01000000000', latitude: 30.04, longitude: 31.23 },
  createFields: ['name', 'city', 'address', 'phone', 'latitude', 'longitude'],
  // A branch that carries no campaign can move country; the one the seed uses cannot, which is the rule in
  // branch-country-move.spec.ts and not something this harness should trip over.
  updateFields: ['name', 'city', 'address', 'phone', 'latitude', 'longitude'],
  create: async (payload) => {
    const res = await request(ctx.http()).post('/v1/brand/branches').set(brand()).send(payload);
    return { status: res.status, body: res.body };
  },
  read: async (id) => {
    const res = await request(ctx.http()).get(`/v1/admin/branches/${id}`).set(admin());
    if (res.status !== 200) throw new Error(`fixture: admin branch read answered ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  },
  patch: async (id, payload) => {
    const res = await request(ctx.http()).patch(`/v1/brand/branches/${id}`).set(brand()).send(payload);
    return { status: res.status, body: res.body };
  },
};

const invitation: RoundTripEntity = {
  name: 'invitation',
  base: {},
  createFields: ['deliverables'],
  // No update path exists: an invitation is answered, countered or declined, never patched field by field.
  updateFields: [],
  create: async (payload) => {
    const campaignId = await collectingCampaign(`rt-invitation-${uniq()}`);
    const { influencerId, branchId } = await inviteable();
    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [influencerId], branchId, ...payload });
    return { status: res.status, body: { ...res.body, campaignId } };
  },
  read: async (id) => {
    const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, id));
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${row.campaignId}/invitations`).set(admin());
    if (res.status !== 200) throw new Error(`fixture: admin invitation read answered ${res.status} ${JSON.stringify(res.body)}`);
    const list = Array.isArray(res.body) ? res.body : res.body.items ?? [];
    const found = list.find((item: { id: string }) => item.id === id);
    if (!found) throw new Error(`fixture: invitation ${id} is not in the admin list for its campaign`);
    return found;
  },
  patch: async () => ({ status: 0, body: null }),
  notComparable: {
    deliverables: 'a list of objects: the harness compares with !==, and the read answers the same rows in a new array',
  },
};

describe('every branch field survives its round trip', () => {
  it('persists what creation accepted, and returns it on read', async () => {
    const findings = await roundTrip({ ...branch, updateFields: [] });
    expect(findings, describeFindings('branch create', findings)).toEqual([]);
  }, 60_000);

  it('persists what an update accepted, and returns it on read', async () => {
    const findings = await roundTrip({ ...branch, createFields: [] });
    expect(findings, describeFindings('branch update', findings)).toEqual([]);
  }, 60_000);
});

describe('the invitation fixture can invite at all', () => {
  it('accepts a delivery ask and writes a row', async () => {
    const created = await invitation.create({
      deliverables: [{ key: 'rt-story', platform: 'INSTAGRAM', format: 'STORY', quantity: 2 }],
    });
    expect(created.status, `fixture refused: ${JSON.stringify(created.body)}`).toBe(201);
    expect(created.body.invitations?.[0]?.id).toBeTruthy();
  }, 120_000);
});

describe('an invitation keeps the ask it was sent with', () => {
  it('writes the delivery list the brand sent, and reads it back', async () => {
    const created = await invitation.create({ deliverables: [{ key: 'rt-post', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }] });
    expect(created.status, `fixture refused: ${JSON.stringify(created.body)}`).toBe(201);
    const id = created.body.invitations[0].id as string;
    const read = await invitation.read(id);
    // The ask is what the campaign owes her; a list that does not survive is work with no deliverable.
    expect(read.deliverables, 'the invitation read does not carry the delivery list the create accepted').toBeTruthy();
    expect(read.deliverables).toEqual([expect.objectContaining({ key: 'rt-post', platform: 'INSTAGRAM', format: 'POST', quantity: 1 })]);
  }, 120_000);
});

/**
 * The third entity the docstring above promised and never got: the coverage she files against an invitation.
 *
 * It is the row a whole review flow stands on - the brand approves or rejects it, the publish gate counts it,
 * and the campaign is only finished when every slot it asked for has one. A field accepted on submit and
 * dropped on the way in is invisible until somebody notices the post she sent is not on the row.
 *
 * The enums (`platform`, `format`) stay fixed in the base payload: a mutated enum value is a 400, not a lost
 * field, and the harness would report it as one. The two free-form fields are what a caller types.
 */
const coverageInvitationIds = new Map<string, string>();

/**
 * An invitation of her own, on this brand's campaign, owing exactly one post - the state a coverage arrives in.
 *
 * It builds its own rather than borrowing one the seed left: the ask decides which slots a submission may name,
 * and a borrowed invitation would make the fixture depend on what another test filed.
 */
async function submittableInvitation(): Promise<string> {
  await ctx.db
    .update(schema.influencers)
    .set({ ratePerCampaignNet: 5_000, rateCurrency: 'EGP', hasRate: true })
    .where(eq(schema.influencers.id, seed.influencerProfileId));
  const campaignId = await collectingCampaign(`rt-coverage-${uniq()}`);
  const created = await request(ctx.http())
    .post(`/v1/brand/campaigns/${campaignId}/invitations`)
    .set(brand())
    .send({
      influencerIds: [seed.influencerProfileId],
      branchId: seed.branchIds[0],
      deliverables: [{ key: 'rt-cov', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }],
    });
  expect(created.status, `fixture: invite ${JSON.stringify(created.body)}`).toBe(201);
  const invitationId = created.body.invitations[0].id as string;
  await ctx.db.delete(schema.coverages).where(eq(schema.coverages.invitationId, invitationId));
  await ctx.db.update(schema.invitations).set({ executionStatus: 'CHECKED_IN' }).where(eq(schema.invitations.id, invitationId));
  return invitationId;
}

const coverage: RoundTripEntity = {
  name: 'coverage',
  base: { platform: 'INSTAGRAM', format: 'POST', url: 'https://www.instagram.com/p/rt-coverage/', deliverableKey: 'rt-cov' },
  // `deliverableKey` is not mutated: it has to name a slot the invitation actually asked for, so a changed
  // value is a 400 about the ask rather than a field that failed to persist. `platform` and `format` are enums
  // with the same problem. `url` is the fact a caller types, and it is the one that must survive.
  createFields: ['url'],
  // A coverage is never patched: a corrected submission is a new row that supersedes the old one, and the
  // review that decides it is a status transition with its own route.
  updateFields: [],
  create: async (payload) => {
    const invitationId = await submittableInvitation();
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/coverages`)
      .set({ Authorization: `Bearer ${seed.influencerToken}` })
      .send(payload);
    if (res.body?.id) coverageInvitationIds.set(res.body.id, invitationId);
    return { status: res.status, body: res.body };
  },
  read: async (id) => {
    const invitationId = coverageInvitationIds.get(id);
    if (!invitationId) throw new Error(`fixture: coverage ${id} was created outside this harness`);
    const res = await request(ctx.http())
      .get(`/v1/influencer/invitations/${invitationId}/coverages`)
      .set({ Authorization: `Bearer ${seed.influencerToken}` });
    if (res.status !== 200) throw new Error(`fixture: coverage read answered ${res.status} ${JSON.stringify(res.body)}`);
    const list = Array.isArray(res.body) ? res.body : res.body.items ?? [];
    const found = list.find((item: { id: string }) => item.id === id);
    if (!found) throw new Error(`fixture: coverage ${id} is not in her list for invitation ${invitationId}`);
    return found;
  },
  patch: async () => ({ status: 0, body: null }),
};

describe('the coverage fixture can submit at all', () => {
  it('accepts a published link for her own invitation', async () => {
    const created = await coverage.create(coverage.base);
    expect(created.status, `fixture refused: ${JSON.stringify(created.body)}`).toBe(201);
    expect(created.body.id).toBeTruthy();
    expect(created.body.url).toBe(coverage.base.url);
  }, 120_000);
});

describe('a coverage keeps every fact she submitted', () => {
  it('persists what the submit accepted, and returns it on read', async () => {
    const findings = await roundTrip(coverage);
    expect(findings, describeFindings('coverage submit', findings)).toEqual([]);
  }, 180_000);
});
