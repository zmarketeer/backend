import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, headers, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { PERMISSIONS } from '../src/common/permissions.js';

/**
 * A route is reachable by a role, or by a code, and a branch staff member has no route by role.
 *
 * The eleven permission codes existed and were enforced in the WhatsApp module alone, while every brand route read
 * a role list and refused BRANCH_STAFF outright with «Branch staff can only use check-in». So a branch staff member
 * with a correct nav met a closed door on three of her five entries. These tests hold the door itself: she passes
 * the four routes her codes name, is refused the ones they do not, and a brand-level account's access is unchanged
 * on every route touched - that last one is what catches a change that widened something by accident.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
let auth: AuthService;
let branchId: string;
let withCodes: { userId: string };
let withoutCodes: { userId: string };

const FOUR = [PERMISSIONS.DASHBOARD_VIEW, PERMISSIONS.CAMPAIGNS_VIEW, PERMISSIONS.BRANCHES_VIEW, PERMISSIONS.CHECKIN_RECORD];

const staffToken = (who: { userId: string }) => auth.issueTokens(who.userId, 'BRANCH_STAFF', { brandId: seed.brandId, branchId });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function makeStaff(email: string, permissions: string[]) {
  const [template] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'staff1@zmarketeer.com'));
  const [row] = await ctx.db
    .insert(schema.users)
    .values({ email, passwordHash: template.passwordHash, fullName: 'Branch staff', role: 'BRANCH_STAFF', permissions })
    .returning();
  const [member] = await ctx.db.insert(schema.brandMembers).values({ userId: row.id, brandId: seed.brandId, role: 'BRANCH_STAFF' }).returning();
  await ctx.db.insert(schema.brandMemberBranches).values({ memberId: member.id, branchId });
  return { userId: row.id };
}

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
  auth = ctx.app.get(AuthService);
  branchId = seed.branchIds[0];
  withCodes = await makeStaff('doors-with-codes@zmarketeer.com', FOUR);
  withoutCodes = await makeStaff('doors-without-codes@zmarketeer.com', []);
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

describe('a route that names her by role, and the siblings of a screen she owns', () => {
  it('lets a branch staff member reach a route that names BRANCH_STAFF in its own role list, with no code at all', async () => {
    // Her branch card loads the opening hours. The route named her by role and the guard did not read it, so the
    // card read «تعذر تحميل المواعيد» while the route said it accepted her.
    const token = (await staffToken(withoutCodes)).accessToken;
    const hours = await request(ctx.http()).get(`/v1/brand/branches/${branchId}/working-hours`).set(bearer(token));
    expect(hours.status, JSON.stringify(hours.body)).toBe(200);
  });

  it('does not open an unscoped brand route to her just because it names no roles', async () => {
    // The door above is "the route names her". A route with no role list at all names nobody, and must stay shut.
    const token = (await staffToken(withoutCodes)).accessToken;
    const budget = await request(ctx.http()).get('/v1/brand/budget-by-currency').set(bearer(token));
    expect(budget.status).toBe(403);
  });

  it('shuts the branch list on the same code its paged sibling asks for', async () => {
    // `branches/search` asked for the code and `branches` did not, so a branch staff member with no grant could list
    // every branch of the brand - the asymmetry that turned `/campaigns/new` into a 500 for her.
    const open = await request(ctx.http()).get('/v1/brand/branches').set(bearer((await staffToken(withCodes)).accessToken));
    expect(open.status, JSON.stringify(open.body)).toBe(200);

    const shut = await request(ctx.http()).get('/v1/brand/branches').set(bearer((await staffToken(withoutCodes)).accessToken));
    expect(shut.status).toBe(403);
  });

  it('lets her page the campaign grid, because the search route carries the door the list carries', async () => {
    const token = (await staffToken(withCodes)).accessToken;
    const search = await request(ctx.http()).get('/v1/brand/campaigns/search?page=1').set(bearer(token));
    expect(search.status, JSON.stringify(search.body)).toBe(200);

    // The same route without the code stays shut: the door is the code, not the role list.
    const shut = await request(ctx.http()).get('/v1/brand/campaigns/search?page=1').set(bearer((await staffToken(withoutCodes)).accessToken));
    expect(shut.status).toBe(403);
  });

  it('lets a grant of billing.view open the budget read without a brand-level role', async () => {
    const granted = await makeStaff('doors-billing@zmarketeer.com', [PERMISSIONS.BILLING_VIEW]);
    const res = await request(ctx.http()).get('/v1/brand/budget-by-currency').set(bearer((await staffToken(granted)).accessToken));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

describe('the doors a permission code opens', () => {
  it('lets a branch staff member holding the four codes reach the four routes they name', async () => {
    const token = (await staffToken(withCodes)).accessToken;

    const stats = await request(ctx.http()).get('/v1/brand/stats').set(bearer(token));
    expect(stats.status, JSON.stringify(stats.body)).toBe(200);

    const campaigns = await request(ctx.http()).get('/v1/brand/campaigns').set(bearer(token));
    expect(campaigns.status, JSON.stringify(campaigns.body)).toBe(200);

    const branches = await request(ctx.http()).get('/v1/brand/branches/search').set(bearer(token));
    expect(branches.status, JSON.stringify(branches.body)).toBe(200);

    // Check-in is the one that must work: her whole day is that entry. The code is a token that does not exist, so
    // the answer is the visit's own refusal - anything but the guard's 403 means the door opened.
    const checkin = await request(ctx.http()).post('/v1/brand/checkin').set(bearer(token)).send({ token: 'no-such-code-0000' });
    expect(checkin.status).not.toBe(403);
  });

  it('refuses her on the routes whose codes she does not hold', async () => {
    const token = (await staffToken(withCodes)).accessToken;

    const billing = await request(ctx.http()).get('/v1/brand/billing-summary').set(bearer(token));
    expect(billing.status).toBe(403);

    const methods = await request(ctx.http()).get('/v1/brand/payment-methods').set(bearer(token));
    expect(methods.status).toBe(403);
  });

  it('refuses a branch staff member holding no codes at all, with the sentence that names why', async () => {
    const token = (await staffToken(withoutCodes)).accessToken;
    const stats = await request(ctx.http()).get('/v1/brand/stats').set(bearer(token));
    expect(stats.status).toBe(403);
    expect(String(stats.body.message)).toContain('check-in');
  });

  it('leaves a brand-level account exactly as it was on every route touched', async () => {
    const owner = headers(seed.ownerToken, seed.brandId);
    for (const path of ['/v1/brand/stats', '/v1/brand/campaigns', '/v1/brand/branches', '/v1/brand/branches/search', '/v1/brand/billing-summary', '/v1/brand/payment-methods']) {
      const res = await request(ctx.http()).get(path).set(owner);
      expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
    }
  });
});
