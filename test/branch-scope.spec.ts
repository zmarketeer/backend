import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { branchScopeCounters } from '../src/modules/brands/brand-workspace.guard.js';

/**
 * The branch a staff member works in is the token's, the way the brand is.
 *
 * A staff member with one branch is scoped to it by the claim. One with several gets no claim until they choose
 * (the switch mints it) and is answered with BRANCH_CHOICE_REQUIRED meanwhile, rather than being handed all of
 * their branches because that was the easiest thing to count.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let auth: AuthService;
let branchA: string;
let branchB: string;
let multi: { userId: string; memberId: string };
let single: { userId: string };
const decode = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const checkin = (token: string, code = 'no-such-code-0000') => request(ctx.http()).post('/v1/brand/checkin').set(bearer(token)).send({ token: code });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  auth = ctx.app.get(AuthService);
  [branchA, branchB] = seed.branchIds;
  expect(branchB).toBeTruthy();
  const [staff1] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'staff1@zmarketeer.com'));
  single = { userId: staff1.id };
  const [row] = await ctx.db
    .insert(schema.users)
    .values({ email: 'two-branches@zmarketeer.com', passwordHash: staff1.passwordHash, fullName: 'Two branch staff', role: 'BRANCH_STAFF' })
    .returning();
  const [member] = await ctx.db.insert(schema.brandMembers).values({ userId: row.id, brandId: seed.brandId, role: 'BRANCH_STAFF' }).returning();
  await ctx.db.insert(schema.brandMemberBranches).values([{ memberId: member.id, branchId: branchA }, { memberId: member.id, branchId: branchB }]);
  multi = { userId: row.id, memberId: member.id };
}, 180000);
afterAll(async () => {
  await ctx.close();
});

describe('a staff member in two branches', () => {
  it('is asked to choose a branch when the token names none, and the answer says which branches', async () => {
    const pair = await auth.issueTokens(multi.userId, 'BRANCH_STAFF', { brandId: seed.brandId });
    const before = branchScopeCounters.refusedChoiceRequired;
    const res = await checkin(pair.accessToken);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BRANCH_CHOICE_REQUIRED');
    expect(res.body.branchIds.sort()).toEqual([branchA, branchB].sort());
    expect(branchScopeCounters.refusedChoiceRequired).toBe(before + 1);
  });

  it('is scoped to the branch the token names, and a visit at the other branch is refused', async () => {
    const [campaign] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: seed.brandId, name: 'scope', status: 'ACTIVE', currency: 'EGP', budget: 1000 })
      .returning();
    const [influencer] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).limit(1);
    await ctx.db.insert(schema.invitations).values({ campaignId: campaign.id, influencerId: influencer.id, branchId: branchB, status: 'COMPLETED', qrToken: 'qr-branch-b-0001' });
    const asA = await auth.issueTokens(multi.userId, 'BRANCH_STAFF', { brandId: seed.brandId, branchId: branchA });
    const refused = await checkin(asA.accessToken, 'qr-branch-b-0001');
    expect(refused.status).toBe(403);
    // The same person, working in branch B, is not stopped by scope: the next refusal is the visit's own state.
    const asB = await auth.issueTokens(multi.userId, 'BRANCH_STAFF', { brandId: seed.brandId, branchId: branchB });
    const allowed = await checkin(asB.accessToken, 'qr-branch-b-0001');
    expect(allowed.status).not.toBe(403);
    expect(allowed.status).not.toBe(400);
  });

  it('refuses a claim for a branch they are not assigned to, as a stale token after a reassignment would carry', async () => {
    const [otherBrandBranch] = seed.mixedCurrencyBranchIds;
    const pair = await auth.issueTokens(multi.userId, 'BRANCH_STAFF', { brandId: seed.brandId, branchId: otherBrandBranch });
    const before = branchScopeCounters.refusedNotAssigned;
    const res = await checkin(pair.accessToken);
    expect(res.status).toBe(403);
    expect(branchScopeCounters.refusedNotAssigned).toBe(before + 1);
  });

  it('chooses and changes branch through the switch, which mints the claim and keeps it across a refresh', async () => {
    const pair = await auth.issueTokens(multi.userId, 'BRANCH_STAFF', { brandId: seed.brandId });
    const switched = await request(ctx.http()).post('/v1/brand/session/switch').send({ refreshToken: pair.refreshToken, brandId: seed.brandId, branchId: branchB });
    expect(switched.status).toBe(200);
    expect(decode(switched.body.accessToken)).toMatchObject({ bid: seed.brandId, br: branchB });
    const refreshed = await request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken: switched.body.refreshToken });
    expect(decode(refreshed.body.accessToken).br).toBe(branchB);
    // and to the other branch, in the same brand
    const again = await request(ctx.http()).post('/v1/brand/session/switch').send({ refreshToken: refreshed.body.refreshToken, brandId: seed.brandId, branchId: branchA });
    expect(decode(again.body.accessToken).br).toBe(branchA);
  });

  it('gets no branch claim from the switch when none is named, and refuses an unassigned or non-staff branch', async () => {
    const pair = await auth.issueTokens(multi.userId, 'BRANCH_STAFF', { brandId: seed.brandId });
    const none = await request(ctx.http()).post('/v1/brand/session/switch').send({ refreshToken: pair.refreshToken, brandId: seed.brandId });
    expect(none.status).toBe(200);
    expect(decode(none.body.accessToken).br).toBeUndefined();
    const [otherBrandBranch] = seed.mixedCurrencyBranchIds;
    const wrong = await request(ctx.http()).post('/v1/brand/session/switch').send({ refreshToken: none.body.refreshToken, brandId: seed.brandId, branchId: otherBrandBranch });
    expect(wrong.status).toBe(403);

    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const ownerPair = await auth.issueTokens(owner.id, 'ORG_OWNER', { brandId: seed.brandId });
    const forOwner = await request(ctx.http()).post('/v1/brand/session/switch').send({ refreshToken: ownerPair.refreshToken, brandId: seed.brandId, branchId: branchA });
    expect(forOwner.status).toBe(403);
  });
});

describe('a staff member in one branch', () => {
  it('is scoped by the claim, and an older token with no claim is answered from the single assignment and counted', async () => {
    const login = await auth.issueTokens(single.userId, 'BRANCH_STAFF', { brandId: seed.brandId });
    const before = { no: branchScopeCounters.brandNoBranch, resolved: branchScopeCounters.resolvedFromMembership };
    const res = await checkin(login.accessToken);
    expect(res.status).toBe(404);
    expect(branchScopeCounters.brandNoBranch).toBe(before.no + 1);
    expect(branchScopeCounters.resolvedFromMembership).toBe(before.resolved + 1);

    const [member] = await ctx.db.select().from(schema.brandMembers).where(eq(schema.brandMembers.userId, single.userId));
    const [assigned] = await ctx.db.select().from(schema.brandMemberBranches).where(eq(schema.brandMemberBranches.memberId, member.id));
    const claimed = await auth.issueTokens(single.userId, 'BRANCH_STAFF', { brandId: seed.brandId, branchId: assigned.branchId });
    const noMore = branchScopeCounters.brandNoBranch;
    expect((await checkin(claimed.accessToken)).status).toBe(404);
    // a request that carries the branch is not a request that arrived without one
    expect(branchScopeCounters.brandNoBranch).toBe(noMore);
  });

  it('is not counted for a brand-level member, who carries no branch by design', async () => {
    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const pair = await auth.issueTokens(owner.id, 'ORG_OWNER', { brandId: seed.brandId });
    const before = branchScopeCounters.brandNoBranch;
    const res = await request(ctx.http()).get('/v1/brand/branches').set(bearer(pair.accessToken));
    expect(res.status).toBe(200);
    expect(branchScopeCounters.brandNoBranch).toBe(before);
  });
});

describe('/health', () => {
  it('reports how often a branch staff request arrives with a brand and no branch', async () => {
    const res = await request(ctx.http()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.branchScope).toEqual({
      brandNoBranch: branchScopeCounters.brandNoBranch,
      resolvedFromMembership: branchScopeCounters.resolvedFromMembership,
      refusedChoiceRequired: branchScopeCounters.refusedChoiceRequired,
      refusedNotAssigned: branchScopeCounters.refusedNotAssigned,
    });
    expect(res.body.branchScope.brandNoBranch).toBeGreaterThan(0);
  });
});

describe('the workspace switcher tells a staff member which branches are theirs', () => {
  it('lists the branches they are assigned to, and counts those rather than the brand\'s', async () => {
    // A third branch on the brand that this person is not assigned to: the old count reported it to them.
    const [other] = await ctx.db
      .select({ countryCode: schema.branches.countryCode, currency: schema.branches.currency })
      .from(schema.branches)
      .where(eq(schema.branches.id, branchA));
    await ctx.db.insert(schema.branches).values({ brandId: seed.brandId, name: 'Branch Not Assigned', countryCode: other.countryCode, currency: other.currency });
    const pair = await auth.issueTokens(multi.userId, 'BRANCH_STAFF', { brandId: seed.brandId });
    const res = await request(ctx.http()).get('/v1/me/brands').set(bearer(pair.accessToken));
    expect(res.status).toBe(200);
    const mine = res.body.find((b: any) => b.id === seed.brandId);
    const names = await ctx.db
      .select({ id: schema.branches.id, name: schema.branches.name })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, seed.brandId));
    const assigned = names.filter((b) => b.id === branchA || b.id === branchB).sort((a, b) => a.name.localeCompare(b.name));
    expect(mine.branches).toEqual(assigned);
    expect(mine.branchCount).toBe(2);
    // the brand has more than two, so the old count is what this is not
    expect(names.length).toBeGreaterThan(2);
  });

  it('counts one for a staff member assigned to one branch', async () => {
    const pair = await auth.issueTokens(single.userId, 'BRANCH_STAFF', { brandId: seed.brandId });
    const res = await request(ctx.http()).get('/v1/me/brands').set(bearer(pair.accessToken));
    const mine = res.body.find((b: any) => b.id === seed.brandId);
    expect(mine.branchCount).toBe(1);
    expect(mine.branches).toHaveLength(1);
  });

  it('leaves the shape alone for a brand-level member, who is not scoped to a branch', async () => {
    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const pair = await auth.issueTokens(owner.id, 'ORG_OWNER', { brandId: seed.brandId });
    const res = await request(ctx.http()).get('/v1/me/brands').set(bearer(pair.accessToken));
    const mine = res.body.find((b: any) => b.id === seed.brandId);
    expect(mine.branches).toBeUndefined();
    const all = await ctx.db.select({ id: schema.branches.id }).from(schema.branches).where(eq(schema.branches.brandId, seed.brandId));
    expect(mine.branchCount).toBe(all.length);
    expect(mine.memberId).toBeUndefined();
  });
});

describe('a claimless brand request that is refused', () => {
  it('names the route and the outcome in a log line, so the counter can be traced to a flow', async () => {
    // A brand-level owner in two brands has no brand claim: the guard refuses with the choice message.
    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.ownerUserId, owner.id));
    const [second] = await ctx.db.insert(schema.brands).values({ organizationId: org.id, name: 'Log Second Brand' }).returning();
    await ctx.db.insert(schema.brandMembers).values({ userId: owner.id, brandId: second.id, role: 'ORG_OWNER' });
    const pair = await auth.issueTokens(owner.id, 'ORG_OWNER', {});
    const warnings: { event?: string; route?: string; outcome?: string; memberships?: number }[] = [];
    const spy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(((message: any) => {
      if (message?.event === 'BRAND_CLAIM_MISSING') warnings.push(message);
    }) as never);
    try {
      const res = await request(ctx.http()).get('/v1/brand/branches').set(bearer(pair.accessToken));
      expect(res.status).toBe(400);
    } finally {
      spy.mockRestore();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ event: 'BRAND_CLAIM_MISSING', outcome: 'refused-ambiguous', route: '/v1/brand/branches', method: 'GET' });
    expect(warnings[0].memberships).toBeGreaterThanOrEqual(2);
  });
});
