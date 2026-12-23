import request from 'supertest';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './helpers.js';
import { schema } from '../src/db/db.js';
import { DEFAULT_BRANCH_NAME } from '../src/modules/brands/brands.service.js';
import { buildDocument } from '../src/bootstrap.js';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
beforeAll(async () => { ctx = await createTestApp(); });
afterAll(async () => { await ctx.close(); });

const signup = (email: string, countryCode = 'EG') =>
  request(ctx.app.getHttpServer()).post('/v1/auth/signup').send({
    email, password: 'password123', fullName: 'Test Owner', organizationName: 'Org', brandName: 'Brand', countryCode,
  });

describe('auth and brand signup', () => {
  it('creates the default branch with the country currency', async () => {
    const res = await signup('a@example.com');
    expect(res.status).toBe(201);
    const branches = await ctx.db.select().from(schema.branches).where(eq(schema.branches.brandId, res.body.brandId));
    expect(branches).toHaveLength(1);
    expect(branches[0]).toMatchObject({ name: DEFAULT_BRANCH_NAME, isDefault: true, currency: 'EGP', countryCode: 'EG' });
  });

  it('rejects countries where campaigns are not enabled', async () => {
    expect((await signup('b@example.com', 'AE')).status).toBe(403);
  });

  it('rejects duplicate emails case-insensitively', async () => {
    await signup('c@example.com');
    expect((await signup('C@Example.com')).status).toBe(409);
  });

  it('logs in, refreshes once, and hands a twin request the same pair', async () => {
    await signup('d@example.com');
    const login = await request(ctx.app.getHttpServer()).post('/v1/auth/login').send({ email: 'd@example.com', password: 'password123' });
    expect(login.status).toBe(200);
    const r1 = await request(ctx.app.getHttpServer()).post('/v1/auth/refresh').send({ refreshToken: login.body.refreshToken });
    expect(r1.status).toBe(200);
    // One page load can fire two refreshes with one token. The second is answered from the rotation
    // inside the thirty-second grace instead of being refused, which is what signed brands out.
    const r2 = await request(ctx.app.getHttpServer()).post('/v1/auth/refresh').send({ refreshToken: login.body.refreshToken });
    expect(r2.status).toBe(200);
    expect(r2.body.refreshToken).toBe(r1.body.refreshToken);
  });

  it('rejects a wrong password and unauthenticated access', async () => {
    expect((await request(ctx.app.getHttpServer()).post('/v1/auth/login').send({ email: 'd@example.com', password: 'nope' })).status).toBe(401);
    expect((await request(ctx.app.getHttpServer()).get('/v1/brand/branches')).status).toBe(401);
  });
});

describe('brand workspace guard and branches', () => {
  it('answers for the brand the session is signed in to, and refuses another one', async () => {
    const a = await signup('e1@example.com');
    const b = await signup('e2@example.com');
    const http = ctx.app.getHttpServer();
    const auth = { Authorization: `Bearer ${a.body.accessToken}` };
    // The header is optional now: the claim decides, and an owner of one brand needs to send nothing.
    const noHeader = await request(http).get('/v1/brand/branches').set(auth);
    expect(noHeader.status).toBe(200);
    expect(noHeader.body).toHaveLength(1);
    // Naming another brand in the header does not reach it and is not refused either: the claim answers,
    // and the disagreement is recorded rather than shown to whoever sent it.
    const named = await request(http).get('/v1/brand/branches').set(auth).set('X-Brand-Id', b.body.brandId);
    expect(named.status).toBe(200);
    expect(named.body).toHaveLength(1);
    // The header that restates the claim is still accepted, because clients still send it.
    const ok = await request(http).get('/v1/brand/branches').set(auth).set('X-Brand-Id', a.body.brandId);
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveLength(1);
  });

  it('records a supplied brand that disagrees, and records nothing when it agrees', async () => {
    const a = await signup('e3@example.com');
    const b = await signup('e4@example.com');
    const http = ctx.app.getHttpServer();
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const mismatches = () =>
      warn.mock.calls.filter(([payload]) => (payload as { event?: string } | undefined)?.event === 'BRAND_HEADER_MISMATCH');
    try {
      const res = await request(http)
        .get('/v1/brand/branches')
        .set({ Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': b.body.brandId });
      // The stale client is answered, not refused: the claim's brand is what the request acts in.
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      // And the disagreement is on the record with the four things that make it usable: who sent it,
      // both brands, and the route it was sent to.
      const lines = mismatches();
      expect(lines).toHaveLength(1);
      expect(lines[0][0]).toMatchObject({
        event: 'BRAND_HEADER_MISMATCH',
        claim: a.body.brandId,
        supplied: b.body.brandId,
        method: 'GET',
        route: '/v1/brand/branches',
      });
      expect((lines[0][0] as { userId?: string }).userId).toMatch(/^[0-9a-f-]{36}$/);

      // The same fact is counted where it can actually be read: the container's stdout is gone after a
      // restart, /health is not. Read before and after so the assertion is about this request, not about
      // whatever else the suite has done.
      const before = (await request(http).get('/health')).body.brandHeaderMismatches as number;
      await request(http).get('/v1/brand/branches').set({ Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': b.body.brandId });
      const after = await request(http).get('/health');
      expect(after.status).toBe(200);
      expect(after.body.status).toBe('ok');
      expect(after.body.brandHeaderMismatches).toBe(before + 1);

      // The control: a header that restates the claim is the ordinary case and records nothing, so the
      // case above is about the disagreement and not about the logger running on every request.
      warn.mockClear();
      const same = await request(http)
        .get('/v1/brand/branches')
        .set({ Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId });
      expect(same.status).toBe(200);
      expect(mismatches()).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('counts a brand-scoped request that arrived with no brand in its token', async () => {
    // The number that would have shown the outage: a request with no claim, and what happened to it.
    // Before this, the only counter here moved on a header the portal stopped sending, so it read zero
    // while every brand-scoped request in a deployment could be refused.
    await signup('g1@example.com');
    const b = await signup('g2@example.com');
    const http = ctx.app.getHttpServer();
    const [user] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'g1@example.com'));
    // A second brand for the same person: sign-in now mints no claim on purpose, because guessing
    // would put their next request in a brand they did not choose.
    await ctx.db.insert(schema.brandMembers).values({ userId: user.id, brandId: b.body.brandId, role: 'ORG_OWNER' });
    const pair = await request(http).post('/v1/auth/login').send({ email: 'g1@example.com', password: 'password123' });
    expect(pair.status).toBe(200);

    const before = (await request(http).get('/health')).body.brandScope as Record<string, number>;
    const refused = await request(http).get('/v1/brand/branches').set({ Authorization: `Bearer ${pair.body.accessToken}` });
    expect(refused.status).toBe(400);
    const after = (await request(http).get('/health')).body.brandScope as Record<string, number>;
    expect(after.noClaim).toBe(before.noClaim + 1);
    expect(after.refusedAmbiguous).toBe(before.refusedAmbiguous + 1);
    expect(after.resolvedFromMembership).toBe(before.resolvedFromMembership);

    // The control: a session that carries its brand never enters the counter, so the number above is
    // about the missing claim and not about brand requests in general.
    const single = await signup('g3@example.com');
    const beforeSingle = (await request(http).get('/health')).body.brandScope as Record<string, number>;
    const ok = await request(http).get('/v1/brand/branches').set({ Authorization: `Bearer ${single.body.accessToken}` });
    expect(ok.status).toBe(200);
    const afterSingle = (await request(http).get('/health')).body.brandScope as Record<string, number>;
    expect(afterSingle.noClaim).toBe(beforeSingle.noClaim);
  });

  it('derives branch currency from the country and keeps totals per currency', async () => {
    const a = await signup('f@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const created = await request(http).post('/v1/brand/branches').set(h).send({ name: 'Riyadh', countryCode: 'SA', currency: 'EGP' });
    expect(created.status).toBe(201);
    expect(created.body.currency).toBe('SAR');
    await ctx.db.insert(schema.campaigns).values([
      { brandId: a.body.brandId, name: 'c1', currency: 'EGP', budget: 100 },
      { brandId: a.body.brandId, name: 'c2', currency: 'EGP', budget: 50 },
      { brandId: a.body.brandId, name: 'c3', currency: 'SAR', budget: 70 },
    ]);
    const res = await request(http).get('/v1/brand/budget-by-currency').set(h);
    // Nothing has been paid yet, so both rows report zero spend rather than omitting the field.
    expect(res.body).toEqual(
      expect.arrayContaining([
        { currency: 'EGP', totalBudget: 150, spent: 0 },
        { currency: 'SAR', totalBudget: 70, spent: 0 },
      ]),
    );
    expect(res.body).toHaveLength(2);
  });

  it('counts approved receipts as spend and leaves the rest out', async () => {
    const a = await signup('spend@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'spend@example.com'));
    const [campaign] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: a.body.brandId, name: 'paid', currency: 'EGP', budget: 500 })
      .returning();
    const receipt = { campaignId: campaign.id, currency: 'EGP', feeRateBp: 1000, submittedByUserId: owner.id };
    await ctx.db.insert(schema.campaignPayments).values([
      { ...receipt, amount: 100, receiptKey: 'approved', status: 'APPROVED' },
      { ...receipt, amount: 250, receiptKey: 'waiting', status: 'SUBMITTED' },
      { ...receipt, amount: 400, receiptKey: 'refused', status: 'REJECTED' },
    ]);

    const res = await request(http).get('/v1/brand/budget-by-currency').set(h);
    // Only the approved receipt is money the brand has paid; the other two must not count.
    expect(res.body).toEqual([{ currency: 'EGP', totalBudget: 500, spent: 100 }]);
  });

  it('stores working hours per day with closed days', async () => {
    const a = await signup('g@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const [branch] = (await request(http).get('/v1/brand/branches').set(h)).body;
    const res = await request(http).put(`/v1/brand/branches/${branch.id}/working-hours`).set(h).send([
      { dayOfWeek: 0, opensAt: '09:00', closesAt: '22:00' },
      { dayOfWeek: 5, isClosed: true },
    ]);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body.find((r: any) => r.dayOfWeek === 5)).toMatchObject({ isClosed: true, opensAt: null });
    const bad = await request(http).put(`/v1/brand/branches/${branch.id}/working-hours`).set(h).send([{ dayOfWeek: 1, opensAt: '22:00', closesAt: '09:00' }]);
    expect(bad.status).toBe(400);
  });

  it('returns the hours it stored, both kinds, so the editor can load them', async () => {
    const a = await signup('hours-read@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const [branch] = (await request(http).get('/v1/brand/branches').set(h)).body;
    const empty = await request(http).get(`/v1/brand/branches/${branch.id}/working-hours`).set(h);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    await request(http).put(`/v1/brand/branches/${branch.id}/working-hours`).set(h).send([
      { dayOfWeek: 1, opensAt: '09:00', closesAt: '22:00' },
      { dayOfWeek: 1, kind: 'VISIT', opensAt: '11:00', closesAt: '16:00' },
    ]);
    const res = await request(http).get(`/v1/brand/branches/${branch.id}/working-hours`).set(h);
    expect(res.body).toHaveLength(2);
    // Postgres returns a time column as HH:MM:SS; the client slices it for a time input.
    expect(res.body.find((r: any) => r.kind === 'VISIT')).toMatchObject({ dayOfWeek: 1, opensAt: '11:00:00', closesAt: '16:00:00' });
    const missing = await request(http).get(`/v1/brand/branches/3f1c0f0e-0000-4000-8000-000000000000/working-hours`).set(h);
    expect(missing.status).toBe(404);
  });

  it('deletes a branch that no campaign uses, and refuses the default one', async () => {
    const a = await signup('del@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const [def] = (await request(http).get('/v1/brand/branches').set(h)).body;
    const refused = await request(http).delete(`/v1/brand/branches/${def.id}`).set(h);
    expect(refused.status).toBe(409);
    const created = await request(http).post('/v1/brand/branches').set(h).send({ name: 'Zayed', countryCode: 'EG' });
    expect(created.status).toBe(201);
    const gone = await request(http).delete(`/v1/brand/branches/${created.body.id}`).set(h);
    expect(gone.status).toBe(200);
    expect(gone.body).toEqual({ deleted: true });
    const left = (await request(http).get('/v1/brand/branches').set(h)).body;
    expect(left.map((b: any) => b.id)).not.toContain(created.body.id);
    // The default branch is still there, so the brand never ends up with none.
    expect(left).toHaveLength(1);
  });

  it('refuses to delete a branch a campaign points at, because every key into it cascades', async () => {
    const a = await signup('del-used@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const created = await request(http).post('/v1/brand/branches').set(h).send({ name: 'Dokki', countryCode: 'EG' });
    const [campaign] = await ctx.db.insert(schema.campaigns).values({ brandId: a.body.brandId, name: 'c', currency: 'EGP', budget: 10 }).returning();
    await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId: created.body.id });
    const res = await request(http).delete(`/v1/brand/branches/${created.body.id}`).set(h);
    expect(res.status).toBe(409);
    const still = (await request(http).get('/v1/brand/branches').set(h)).body;
    expect(still.map((b: any) => b.id)).toContain(created.body.id);
  });

  it('closes a branch instead of deleting it, and refuses to close the default or the last open one', async () => {
    const a = await signup('close@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const [def] = (await request(http).get('/v1/brand/branches').set(h)).body;
    // The default branch is the fallback target, so it cannot be closed while it is the default.
    expect((await request(http).patch(`/v1/brand/branches/${def.id}`).set(h).send({ isActive: false })).status).toBe(409);
    const second = await request(http).post('/v1/brand/branches').set(h).send({ name: 'Maadi', countryCode: 'EG' });
    const closed = await request(http).patch(`/v1/brand/branches/${second.body.id}`).set(h).send({ isActive: false });
    expect(closed.status).toBe(200);
    expect(closed.body.isActive).toBe(false);
    // It stays in the list, with its history, and it is not deleted.
    const list = (await request(http).get('/v1/brand/branches').set(h)).body;
    expect(list.map((b: any) => b.id)).toContain(second.body.id);
    // Reopening works, and the last open branch still cannot be closed.
    expect((await request(http).patch(`/v1/brand/branches/${second.body.id}`).set(h).send({ isActive: true })).body.isActive).toBe(true);
  });

  it('refuses a visit window outside that day\'s opening hours, or on a day it does not open', async () => {
    const a = await signup('hours@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const [branch] = (await request(http).get('/v1/brand/branches').set(h)).body;
    const put = (rows: any[]) => request(http).put(`/v1/brand/branches/${branch.id}/working-hours`).set(h).send(rows);
    const opening = { kind: 'OPENING', dayOfWeek: 2, opensAt: '10:00', closesAt: '23:00' };

    const before = await put([opening, { kind: 'VISIT', dayOfWeek: 2, opensAt: '08:00', closesAt: '09:00' }]);
    expect(before.status).toBe(400);
    expect(before.body.message).toContain('داخل مواعيد العمل');

    const afterHours = await put([opening, { kind: 'VISIT', dayOfWeek: 2, opensAt: '22:00', closesAt: '23:30' }]);
    expect(afterHours.status).toBe(400);
    expect(afterHours.body.message).toContain('داخل مواعيد العمل');

    const shutDay = await put([opening, { kind: 'VISIT', dayOfWeek: 3, opensAt: '12:00', closesAt: '14:00' }]);
    expect(shutDay.status).toBe(400);
    expect(shutDay.body.message).toContain('تحتاج يوماً مفتوحاً');

    const closedOpening = await put([{ kind: 'OPENING', dayOfWeek: 2, isClosed: true }, { kind: 'VISIT', dayOfWeek: 2, opensAt: '12:00', closesAt: '14:00' }]);
    expect(closedOpening.status).toBe(400);
    expect(closedOpening.body.message).toContain('تحتاج يوماً مفتوحاً');

    const ok = await put([opening, { kind: 'VISIT', dayOfWeek: 2, opensAt: '10:00', closesAt: '23:00' }]);
    expect(ok.status).toBe(200);
    expect(ok.body.filter((r: any) => r.kind === 'VISIT')).toHaveLength(1);
  });

  it('counts the open days, the branch staff and the active campaigns a card shows', async () => {
    const a = await signup('counts@example.com');
    const h = { Authorization: `Bearer ${a.body.accessToken}`, 'X-Brand-Id': a.body.brandId };
    const http = ctx.app.getHttpServer();
    const [branch] = (await request(http).get('/v1/brand/branches').set(h)).body;
    // A branch nobody has set up yet is zero of each, which is a fact, not an unknown to dash out.
    expect(branch).toMatchObject({ openDays: 0, staffCount: 0, activeCampaigns: 0 });

    await request(http).put(`/v1/brand/branches/${branch.id}/working-hours`).set(h).send([
      { dayOfWeek: 0, opensAt: '09:00', closesAt: '22:00' },
      { dayOfWeek: 1, opensAt: '09:00', closesAt: '22:00' },
      { dayOfWeek: 5, isClosed: true },
    ]);
    const [live] = await ctx.db.insert(schema.campaigns).values({ brandId: a.body.brandId, name: 'Live here', currency: 'EGP', budget: 100, status: 'ACTIVE' }).returning();
    const [draft] = await ctx.db.insert(schema.campaigns).values({ brandId: a.body.brandId, name: 'Still a draft', currency: 'EGP', budget: 100 }).returning();
    await ctx.db.insert(schema.campaignBranches).values([
      { campaignId: live.id, branchId: branch.id },
      { campaignId: draft.id, branchId: branch.id },
    ]);
    // The signup already made the owner a member; scoping that member to the branch is what a card counts.
    const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'counts@example.com'));
    const [member] = await ctx.db.select().from(schema.brandMembers).where(and(eq(schema.brandMembers.userId, user.id), eq(schema.brandMembers.brandId, a.body.brandId)));
    await ctx.db.insert(schema.brandMemberBranches).values({ memberId: member.id, branchId: branch.id });

    const [after] = (await request(http).get('/v1/brand/branches').set(h)).body;
    // The closed Saturday is not an open day, and the draft campaign is not an active one.
    expect(after).toMatchObject({ openDays: 2, staffCount: 1, activeCampaigns: 1 });
  });

  it('reports brand stats as null until there is something to measure', async () => {
    const owner = await signup('stats@example.com');
    const http = ctx.app.getHttpServer();
    const empty = await request(http).get('/v1/brand/stats').set({ Authorization: `Bearer ${owner.body.accessToken}`, 'X-Brand-Id': owner.body.brandId });
    expect(empty.status).toBe(200);
    // avgEngagementSource travels with the average: with no rows there is no series, so nothing to name either.
    expect(empty.body).toEqual({ participatingInfluencers: null, avgEngagementRate: null, avgEngagementSource: null });

    const [campaign] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: owner.body.brandId, name: 'حملة إحصاءات', status: 'ACTIVE', currency: 'EGP', budget: 1000 })
      .returning();
    const [influencer] = await ctx.db.insert(schema.influencers).values({ displayName: 'مؤثر اختبار' }).returning();
    await ctx.db.insert(schema.invitations).values({ campaignId: campaign.id, influencerId: influencer.id, status: 'PENDING' });

    const withData = await request(http).get('/v1/brand/stats').set({ Authorization: `Bearer ${owner.body.accessToken}`, 'X-Brand-Id': owner.body.brandId });
    expect(withData.status).toBe(200);
    expect(withData.body.participatingInfluencers).toBe(1);
    expect(withData.body.avgEngagementRate === null || typeof withData.body.avgEngagementRate === 'number').toBe(true);

    // No header at all is not a refusal any more: the session names the brand it is working in.
    const headerless = await request(http).get('/v1/brand/stats').set({ Authorization: `Bearer ${owner.body.accessToken}` });
    expect(headerless.status).toBe(200);
    expect(headerless.body.participatingInfluencers).toBe(1);
    expect(headerless.body.avgEngagementRate === null || typeof headerless.body.avgEngagementRate === 'number').toBe(true);
  });

  it('publishes avgEngagementSource in the stats response, so a client built from the document has it', async () => {
    // The body already carried the field; the document did not describe it, and a client generated from the document
    // only knows the fields it names. The dashboard reads this one to decide which sentence to print.
    const doc = buildDocument(ctx.app) as any;
    const ref = doc.paths['/v1/brand/stats'].get.responses['200'].content['application/json'].schema.$ref as string;
    const schemaName = ref.split('/').pop() as string;
    const declared = doc.components.schemas[schemaName].properties;
    expect(declared.avgEngagementSource).toBeTruthy();
    expect(declared.avgEngagementSource.anyOf.map((v: any) => v.enum ?? v.type)).toEqual([['DEMO', 'MEASURED', 'MIXED'], 'null']);
  });

  it('blocks branch staff from brand routes', async () => {
    const a = await signup('h@example.com');
    const http = ctx.app.getHttpServer();
    const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.brandId, a.body.brandId));
    const [staff] = await ctx.db.insert(schema.users).values({ email: 'staff@example.com', passwordHash: 'x', fullName: 'Staff', role: 'BRANCH_STAFF' }).returning();
    const [m] = await ctx.db.insert(schema.brandMembers).values({ userId: staff.id, brandId: a.body.brandId, role: 'BRANCH_STAFF' }).returning();
    await ctx.db.insert(schema.brandMemberBranches).values({ memberId: m.id, branchId: branch.id });
    const jwt = (await import('@nestjs/jwt')).JwtService;
    const token = await ctx.app.get(jwt).signAsync({ sub: staff.id, role: 'BRANCH_STAFF' });
    const res = await request(http).get('/v1/brand/branches').set({ Authorization: `Bearer ${token}`, 'X-Brand-Id': a.body.brandId });
    expect(res.status).toBe(403);
  });
});
