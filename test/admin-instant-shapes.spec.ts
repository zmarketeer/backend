import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Every timestamp the admin API returns is an ISO 8601 instant, whichever query built it.
 *
 * The raw `db.execute(sql...)` selects handed back Postgres' own text form, `2026-12-10 12:36:23.287+00`,
 * while the drizzle selects handed back Dates that JSON wrote with a `T` and a `Z`. A screen that
 * formats one shape and not the other printed a bare date where it owed a time, and the staff screen's
 * last-session column did exactly that. This walks each response for anything that looks like a date
 * and insists it carries the time, so a new raw select that forgets `withInstants` fails here.
 */
let ctx: TestCtx;
let adminToken: string;

const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });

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

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  adminToken = s.adminToken;
}, 60000);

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
    const list = await request(ctx.http()).get('/v1/admin/campaigns').set(asAdmin());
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
