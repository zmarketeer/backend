import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, headers, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { PERMISSIONS } from '../src/common/permissions.js';
import { Reflector } from '@nestjs/core';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY, PERMISSION_KEY, BRANCH_STAFF_OK } from '../src/modules/brands/brand-workspace.guard.js';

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

/**
 * The class, not the instance: every mounted brand route has to carry a door.
 *
 * `/v1/brand/branches` answered a branch staff member with every branch of the brand because nobody asked it for
 * a code, and its paged sibling asked for one. That is the same shape as a field that reaches a client because
 * nobody declared it: an absence, invisible to a test that only checks the routes someone remembered to write a
 * test for. So this walks the router - every controller mounted under `v1/brand`, every handler, the roles and the
 * codes resolved from the handler *and* its class - and refuses a route that names neither.
 *
 * Two routes are deliberately open and are named here rather than discovered later: `POST /v1/brand/session/switch`
 * is how any member picks which brand they are working in, so a door on it would be a door on the switch itself,
 * and `POST /v1/brand/checkin` and `POST /v1/brand/coupons/redeem` are opened by `@AllowBranchStaff` because the
 * role is the door there. Anything else that appears on this list is a new route with no door.
 */
const OPEN_ON_PURPOSE = ['POST /v1/brand/session/switch', 'POST /v1/brand/checkin', 'POST /v1/brand/coupons/redeem'];

describe('every brand route carries a door', () => {
  it('names a role, asks for a code, or is on the list of routes that are open on purpose', async () => {
    const reflector = ctx.app.get(Reflector);
    const modules = (ctx.app as any).container.getModules();
    const doorless: string[] = [];
    let seen = 0;
    for (const mod of modules.values()) {
      for (const wrapper of (mod as any).controllers.values()) {
        const cls = (wrapper as any).metatype;
        if (!cls) continue;
        const base = Reflect.getMetadata(PATH_METADATA, cls) as string | undefined;
        if (!base || !base.startsWith('v1/brand')) continue;
        for (const key of Object.getOwnPropertyNames(cls.prototype)) {
          if (key === 'constructor') continue;
          const handler = cls.prototype[key];
          if (typeof handler !== 'function') continue;
          const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
          if (path === undefined) continue;
          const verb = Reflect.getMetadata(METHOD_METADATA, handler);
          const roles = reflector.getAllAndOverride(ROLES_KEY, [handler, cls]);
          const codes = reflector.getAllAndOverride(PERMISSION_KEY, [handler, cls]);
          const staffOk = reflector.getAllAndOverride(BRANCH_STAFF_OK, [handler, cls]);
          seen += 1;
          if (roles?.length || codes?.length || staffOk) continue;
          const full = `/${base}/${path}`.replace(/\/+$/, '');
          doorless.push(`${METHOD_NAMES[verb] ?? verb} ${full}`);
        }
      }
    }
    // A sweep that walked nothing would pass and read like a clean board.
    expect(seen).toBeGreaterThan(80);
    expect(doorless.filter((route) => !OPEN_ON_PURPOSE.includes(route))).toEqual([]);
  });
});

/** Nest's request-method enum, by number, so the sweep can print a route a person can read. */
const METHOD_NAMES: Record<number, string> = { 0: 'GET', 1: 'POST', 2: 'PUT', 3: 'DELETE', 4: 'PATCH', 5: 'ALL', 6: 'OPTIONS', 7: 'HEAD', 8: 'SEARCH' };
