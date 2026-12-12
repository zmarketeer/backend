import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import * as schema from '../src/db/schema/index.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('inviting to a campaign by its start date', () => {
  it('the seeded Glow Lab launch starts after the day the seed ran, so it can be invited to', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, seed.mixedCurrencyBrandId));
    const today = new Date().toISOString().slice(0, 10);
    const launches = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, seed.mixedCurrencyBrandId));
    const launch = launches.find((c) => c.name.startsWith('إطلاق سيروم Glow Lab'));
    expect(campaign).toBeTruthy();
    expect(launch?.startsOn && launch.startsOn > today).toBe(true);
  });

  it('refuses a campaign that already started with a code and its start date in the body', async () => {
    // A campaign that is still collecting responses but whose start date has passed: inviting is allowed in
    // that state, so the refusal this test is about is the start date and not the campaign having gone live.
    // A campaign that is still collecting responses but whose start date has passed: inviting is allowed in
    // that state, so the refusal this test is about is the start date and not the campaign having gone live.
    const [candidate] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, seed.brandId));
    await ctx.db.update(schema.campaigns).set({ status: 'COLLECTING_RESPONSES', startsOn: '2020-01-01' }).where(eq(schema.campaigns.id, candidate.id));
    const [launch] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, candidate.id));
    const [infl] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, seed.influencerProfileId));
    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${launch.id}/invitations`)
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ influencerIds: [infl.id] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CAMPAIGN_ALREADY_STARTED');
    expect(typeof res.body.campaignStart).toBe('string');
  });
});
