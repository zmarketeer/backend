import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * What the admin console reads: a branch, a campaign, an influencer, the instant shapes every list returns, and
 * the 404 a missing row owes.
 *
 * Five files, each booting the application and seeding its own database, all reading through the same admin
 * token. They are one file with one application now, seeded with the largest of the five seeds (six influencers)
 * so no case has less data than it had. None of them writes through the API, so sharing the database cannot
 * change what any of them sees.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let branchId: string;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  branchId = seed.branchIds[0];
}, 240_000);
afterAll(async () => {
  await ctx.close();
});
/**
 * A branch screen needs more than the list row.
 *
 * The admin list gives a name and a city; the row itself holds an address and coordinates, and a branch
 * keeps two schedules (opening hours and bookable visit windows) that the admin had no read of at all.
 * These are the reads that make those drawable, in the same shapes the brand-scope routes already return.
 */

const asAdmin = () => admin();

/**
 * The console's campaign detail. It is held undeployed until this answers, and the campaign list's name
 * now opens it, so the two things that matter are that the row is the campaign's own and that a 404 means
 * "no such campaign" rather than "the read failed".
 */

/**
 * Every timestamp the admin API returns is an ISO 8601 instant, whichever query built it.
 *
 * The raw `db.execute(sql...)` selects handed back Postgres' own text form, `2026-12-10 12:36:23.287+00`,
 * while the drizzle selects handed back Dates that JSON wrote with a `T` and a `Z`. A screen that
 * formats one shape and not the other printed a bare date where it owed a time, and the staff screen's
 * last-session column did exactly that. This walks each response for anything that looks like a date
 * and insists it carries the time, so a new raw select that forgets `withInstants` fails here.
 */

/**
 * Every `...At` field in the body, wherever it sits in the tree.
 *
 * The suffix is the contract: `createdAt` and `lastSessionAt` are moments and carry a time. `startsOn`
 * and `endsOn` are dates on a calendar, and a bare `2026-11-27` is the right answer for those.
 */
function momentFields(value: unknown, found: { key: string; value: string }[] = []): { key: string; value: string }[] {
  if (Array.isArray(value)) {
    for (const item of value) momentFields(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (/At$/.test(key) && typeof item === 'string') found.push({ key, value: item });
      else momentFields(item, found);
    }
  }
  return found;
}

/** `2026-12-10T12:36:23.287Z`, and nothing with a space where the T belongs. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function expectInstants(path: string, { allowEmpty = false } = {}) {
  const res = await request(ctx.http()).get(path).set(asAdmin());
  expect(res.status, path).toBe(200);
  const moments = momentFields(res.body);
  // A route with no moments at all proves nothing, so it says so rather than passing quietly, unless
  // the seeded data has no row of that kind to look at.
  if (!allowEmpty) expect(moments.length, `${path} returned no ...At fields to check`).toBeGreaterThan(0);
  for (const moment of moments) expect(moment.value, `${path} ${moment.key}`).toMatch(ISO_INSTANT);
  return res.body;
}

/**
 * An admin detail route asked for a row that does not exist answers "not found", not a server error.
 *
 * A 5xx where the answer is "no such row" reads as an outage to whoever hits it, and the console can only draw
 * its not-found page for a 400 or a 404 - anything else is a gateway error page in the address bar. This walks
 * every admin detail route with an id that is a valid uuid and belongs to nothing, and holds the answer to 404
 * (or 400 where the route validates something else first). A 500 fails the case and names the route.
 */

const MISSING = '00000000-0000-4000-8000-000000000000';

/** Every admin detail route that takes an id in its path. */
const ROUTES = [
  '/v1/admin/organizations/:id',
  '/v1/admin/brands/:id',
  '/v1/admin/branches/:id',
  '/v1/admin/branches/:id/working-hours',
  '/v1/admin/branches/:id/visit-windows',
  '/v1/admin/campaigns/:id',
  '/v1/admin/campaigns/:id/settlements',
  '/v1/admin/campaigns/:id/invitations',
  '/v1/admin/influencers/:id',
  '/v1/admin/influencers/:id/detail',
  '/v1/admin/users/:id/devices',
];

describe('the admin branch reads', () => {
  it('returns the branch with the fields the list row does not carry', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/branches/${branchId}`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(branchId);
    // These three exist in the table and were simply never selected for the console.
    expect(res.body).toHaveProperty('address');
    expect(res.body).toHaveProperty('latitude');
    expect(res.body).toHaveProperty('longitude');
    expect(res.body.brandName).toBeTruthy();
    expect(res.body.organizationName).toBeTruthy();
    // Timestamps keep the one shape the admin API speaks.
    expect(res.body.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('returns the branch hours, and only that branch’s', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/branches/${branchId}/working-hours`).set(admin());
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
    for (const row of res.body) expect(row.branchId).toBe(branchId);
  });

  it('returns the branch visit windows, and only that branch’s', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/branches/${branchId}/visit-windows`).set(admin());
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    for (const row of res.body) expect(row.branchId).toBe(branchId);
  });

  it('answers 404 for a branch that is not there, on all three reads', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    for (const path of ['', '/working-hours', '/visit-windows']) {
      const res = await request(ctx.http()).get(`/v1/admin/branches/${missing}${path}`).set(admin());
      expect(res.status, path).toBe(404);
    }
  });

  it('answers 400 for a malformed id rather than 404', async () => {
    const res = await request(ctx.http()).get('/v1/admin/branches/not-a-uuid').set(admin());
    expect(res.status).toBe(400);
  });
});

describe('the admin campaign detail', () => {
  it('answers the campaign row, its types and its branches', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).limit(1);
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${campaign.id}`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: campaign.id,
      name: campaign.name,
      status: campaign.status,
      currency: campaign.currency,
      types: expect.any(Array),
      branches: expect.any(Array),
      invitationCount: expect.any(Number),
      pendingCoverages: expect.any(Number),
    });
    expect(typeof res.body.brandName).toBe('string');
    expect(typeof res.body.organizationName).toBe('string');
    // The counts are the same ones the list carries, read from the rows rather than stored.
    const invitations = (await ctx.db.select().from(schema.invitations)).filter((row) => row.campaignId === campaign.id);
    expect(res.body.invitationCount).toBe(invitations.length);

    const linked = await ctx.db.select().from(schema.campaignBranches).where(eq(schema.campaignBranches.campaignId, campaign.id));
    expect(res.body.branches.map((branch: { id: string }) => branch.id).sort()).toEqual(linked.map((row) => row.branchId).sort());
  });

  it('answers 404 for a campaign that does not exist, and only for that', async () => {
    const missing = await request(ctx.http())
      .get('/v1/admin/campaigns/00000000-0000-4000-8000-000000000000')
      .set(admin());
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe('Campaign not found');

    // A malformed id is a bad request, not a missing campaign: the screen must not read it as absence.
    const malformed = await request(ctx.http()).get('/v1/admin/campaigns/not-a-uuid').set(admin());
    expect(malformed.status).toBe(400);
  });

  it('is a platform read: a brand owner is refused', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).limit(1);
    const refused = await request(ctx.http())
      .get(`/v1/admin/campaigns/${campaign.id}`)
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});

describe('the influencer by id, for the verification review pane', () => {
  it('reads one influencer the queue lists', async () => {
    const list = await request(ctx.http()).get('/v1/admin/influencers?page=1&pageSize=5').set(admin());
    expect(list.status).toBe(200);
    const row = list.body.items[0];
    expect(row).toBeTruthy();

    const one = await request(ctx.http()).get(`/v1/admin/influencers/${row.id}`).set(admin());
    expect(one.status).toBe(200);
    // The same facts the queue carries, and the pane opens on the person it names rather than on a
    // row somebody else had in memory.
    expect(one.body.id).toBe(row.id);
    expect(one.body.displayName).toBe(row.displayName);
    expect(one.body.approvalStatus).toBe(row.approvalStatus);
    expect(Array.isArray(one.body.accounts)).toBe(true);
  });

  it('answers not found for an id that is not an influencer', async () => {
    const res = await request(ctx.http()).get('/v1/admin/influencers/00000000-0000-4000-8000-000000000000').set(admin());
    expect(res.status).toBe(404);
  });

  it('refuses an id that is not a uuid at all', async () => {
    const res = await request(ctx.http()).get('/v1/admin/influencers/not-a-uuid').set(admin());
    expect(res.status).toBe(400);
  });

  it('is admin only', async () => {
    const list = await request(ctx.http()).get('/v1/admin/influencers?page=1&pageSize=1').set(admin());
    const id = list.body.items[0].id;
    const res = await request(ctx.http()).get(`/v1/admin/influencers/${id}`).set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(res.status).toBe(403);
  });
});

describe('the admin API speaks one timestamp shape', () => {
  it('staff: createdAt and lastSessionAt are instants', async () => {
    const body = await expectInstants('/v1/admin/staff');
    const withSession = body.items.find((item: { lastSessionAt: string | null }) => item.lastSessionAt);
    expect(withSession.lastSessionAt).toMatch(ISO_INSTANT);
  });

  it('organizations list and one organization', async () => {
    const list = await expectInstants('/v1/admin/organizations');
    await expectInstants(`/v1/admin/organizations/${list.items[0].id}`);
  });

  it('influencers list and one influencer', async () => {
    const list = await expectInstants('/v1/admin/influencers');
    await expectInstants(`/v1/admin/influencers/${list.items[0].id}`);
  });

  it('campaign detail', async () => {
    const list = await request(ctx.http()).get('/v1/admin/campaigns').set(admin());
    expect(list.status).toBe(200);
    await expectInstants(`/v1/admin/campaigns/${list.body.items[0].id}`);
  });

  it('coverages', async () => {
    await expectInstants('/v1/admin/coverages');
  });

  it('push deliveries', async () => {
    // No push has been delivered in the seeded data, so there is no row to check here.
    await expectInstants('/v1/admin/push-deliveries', { allowEmpty: true });
  });
});

describe('an admin detail route asked for a row that does not exist', () => {
  it('answers 404 rather than a server error, on every route that takes an id', async () => {
    const wrong: string[] = [];
    for (const route of ROUTES) {
      const res = await request(ctx.http()).get(route.replace(':id', MISSING)).set(admin());
      if (res.status !== 404) wrong.push(`${route} -> ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });
});
