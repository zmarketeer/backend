import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { describeFindings, roundTrip, type RoundTripEntity } from './round-trip.js';

/**
 * The campaign round trip: every field a brand can send is sent, then read back, then compared.
 *
 * This is the harness's first entity and it is first because all three of tonight's silent failures were
 * campaigns: a deadline the edit screen could not set (#433), a budget that did not stick on a live
 * campaign, and a budget the create wizard never sent. The two static checks that were tried are blind to
 * the class - see `test/round-trip.ts` - so this asks the only question that can be answered.
 *
 * The spec asserts on the whole finding list at once and prints it: the first run is meant to show the
 * size of the problem, not to stop at the first field.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

const brand = () => headers(seed.ownerToken, seed.brandId);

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
