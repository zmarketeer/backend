import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';

/**
 * A campaign is priced in the country its branches name, so a branch cannot move to another country and
 * take a campaign with it. Creation already refuses a selection that spans two countries; this file holds
 * the edit path to the same refusal, because a rule that only exists at creation is a rule an edit undoes.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 2);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

async function campaignOn(branchIds: string[], name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing', branchIds });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

describe('moving a branch to another country', () => {
  it('refuses while the branch is on a draft campaign with its other branch, so the campaign stays in one country', async () => {
    const [first, second] = seed.branchIds;
    await campaignOn([first, second], 'حملة على فرعين');
    const res = await request(ctx.http()).patch(`/v1/brand/branches/${second}`).set(brand()).send({ countryCode: 'SA' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BRANCH_MOVE_SPLITS_CAMPAIGN');
  });

  it('refuses once the campaign has been priced, because its country is what it was charged in', async () => {
    const [first, second] = seed.branchIds;
    const id = await campaignOn([first, second], 'حملة مدفوعة');
    // Submitting sends the invitations, which is what closes the draft and fixes the campaign's country.
    const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
    expect(moved.status).toBe(201);
    const res = await request(ctx.http()).patch(`/v1/brand/branches/${second}`).set(brand()).send({ countryCode: 'SA' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BRANCH_ON_PRICED_CAMPAIGN');
  });

  it('allows a branch with no campaign on it to move, because nothing is priced in its country', async () => {
    const created = await request(ctx.http()).post('/v1/brand/branches').set(brand()).send({ name: 'فرع جديد', countryCode: 'EG' });
    expect(created.status).toBe(201);
    const res = await request(ctx.http()).patch(`/v1/brand/branches/${created.body.id}`).set(brand()).send({ countryCode: 'SA' });
    expect(res.status).toBe(200);
    expect(res.body.countryCode).toBe('SA');
  });
});
