import request from 'supertest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The branch screen: the list page and its card counts, and the country a branch cannot leave with a
 * campaign on it.
 *
 * Two files that each booted the application and seeded a brand. They share one application and the
 * larger of the two seeds (four branches). The page's cases read before the move cases write, in this
 * order, so the page sees the seed it was written against.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

/**
 * A campaign is priced in the country its branches name, so a branch cannot move to another country and
 * take a campaign with it. Creation already refuses a selection that spans two countries; this file holds
 * the edit path to the same refusal, because a rule that only exists at creation is a rule an edit undoes.
 */

async function campaignOn(branchIds: string[], name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing', branchIds });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

describe('the branch list page', () => {
  it('answers one page with the count, and each row carries the card counts', async () => {
    const all = await request(ctx.http()).get('/v1/brand/branches').set(h());
    expect(all.status).toBe(200);
    const total = all.body.length;
    expect(total).toBeGreaterThan(1);

    const first = await request(ctx.http()).get('/v1/brand/branches/search?pageSize=1&page=1').set(h());
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(total);
    expect(first.body.limit).toBe(1);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.items[0]).toMatchObject({
      openDays: expect.any(Number),
      staffCount: expect.any(Number),
      activeCampaigns: expect.any(Number),
    });

    // The default branch leads the list, and the second page is a different branch.
    expect(first.body.items[0].isDefault).toBe(true);
    const second = await request(ctx.http()).get('/v1/brand/branches/search?pageSize=1&page=2').set(h());
    expect(second.body.total).toBe(total);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);

    // Every branch appears exactly once across the pages: no row repeated at a boundary.
    const ids: string[] = [];
    for (let page = 1; page <= total; page += 1) {
      const res = await request(ctx.http()).get(`/v1/brand/branches/search?pageSize=1&page=${page}`).set(h());
      ids.push(...res.body.items.map((branch: any) => branch.id));
    }
    expect(new Set(ids).size).toBe(total);
  });

  it('filters by name or city, and the count describes the filtered list', async () => {
    const all = await request(ctx.http()).get('/v1/brand/branches').set(h());
    const name: string = all.body[0].name;
    const res = await request(ctx.http()).get(`/v1/brand/branches/search?q=${encodeURIComponent(name)}`).set(h());
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((branch: any) => branch.name === name || branch.city === name)).toBe(true);
    expect(res.body.total).toBe(res.body.items.length);
  });

  it('keeps the array route, which the pickers need in full', async () => {
    const res = await request(ctx.http()).get('/v1/brand/branches').set(h());
    expect(Array.isArray(res.body)).toBe(true);
  });
});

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
