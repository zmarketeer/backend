import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('platform admin', () => {
  it('keeps brand owners out of admin routes', async () => {
    const res = await request(ctx.http()).get('/v1/admin/settings').set(headers(seed.ownerToken, seed.brandId));
    expect(res.status).toBe(403);
    expect((await request(ctx.http()).get('/v1/admin/settings')).status).toBe(401);
  });

  it('returns the default settings', async () => {
    const res = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.tiers).toHaveLength(3);
    expect(res.body.features).toMatchObject({ chat: false, supportTicketSystem: false });
    expect(res.body.discovery.pageSize).toBe(20);
  });

  it('validates tier thresholds before saving', async () => {
    const bad = await request(ctx.http())
      .put('/v1/admin/settings/tiers')
      .set(admin())
      .send([{ name: 'A', minCredibilityScore: 120, minFollowers: -1, minEngagementRate: 0 }]);
    expect(bad.status).toBe(400);
    const duplicate = await request(ctx.http())
      .put('/v1/admin/settings/tiers')
      .set(admin())
      .send([
        { name: 'A', minCredibilityScore: 80, minFollowers: 1000, minEngagementRate: 1 },
        { name: 'A', minCredibilityScore: 10, minFollowers: 10, minEngagementRate: 0 },
      ]);
    expect(duplicate.status).toBe(400);
    const unknown = await request(ctx.http()).put('/v1/admin/settings/nope').set(admin()).send({});
    expect(unknown.status).toBe(400);

    // A tier name is capped at eight characters wherever it is written: the same ceiling the admin
    // patch puts on an influencer's tier. Two limits for one field left the console's form as the only
    // thing refusing a name this endpoint accepted.
    const tooLong = await request(ctx.http())
      .put('/v1/admin/settings/tiers')
      .set(admin())
      .send([{ name: 'EXCELLENT_PLUS', minCredibilityScore: 90, minFollowers: 1000, minEngagementRate: 1 }]);
    expect(tooLong.status).toBe(400);
  });

  it('saves valid tiers', async () => {
    // A band is followers and engagement now: the credibility floor went with the score it measured.
    const tiers = [
      { name: 'A', minFollowers: 200000, minEngagementRate: 3.5 },
      { name: 'B', minFollowers: 50000, minEngagementRate: 2 },
      { name: 'C', minFollowers: 0, minEngagementRate: 0 },
    ];
    const res = await request(ctx.http()).put('/v1/admin/settings/tiers').set(admin()).send(tiers);
    expect(res.status).toBe(200);
    const reread = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    expect(reread.body.tiers).toEqual(tiers);
  });

  it('drives the currency list from enabled countries', async () => {
    const before = await request(ctx.http()).get('/v1/public/currencies');
    expect(before.body.currencies).toEqual(['EGP', 'SAR']);

    const off = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ campaignsEnabled: false });
    expect(off.status).toBe(200);
    const after = await request(ctx.http()).get('/v1/public/currencies');
    expect(after.body.currencies).toEqual(['EGP']);

    const signup = await request(ctx.http()).post('/v1/auth/signup').send({
      email: 'sa@example.com',
      password: 'password123',
      fullName: 'Saudi Owner',
      organizationName: 'Org',
      brandName: 'Brand',
      countryCode: 'SA',
    });
    expect(signup.status).toBe(403);

    const empty = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({});
    expect(empty.status).toBe(400);

    await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ campaignsEnabled: true });
    const restored = await request(ctx.http()).get('/v1/public/currencies');
    expect(restored.body.currencies).toEqual(['EGP', 'SAR']);
  });
});

describe('platform admin console API', () => {
  it('summarises platform activity for the dashboard', async () => {
    const res = await request(ctx.http()).get('/v1/admin/stats').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.organizations).toBeGreaterThan(0);
    expect(res.body.influencers).toBe(24);
    expect(res.body.brands).toBeGreaterThan(0);
    expect(res.body.active_branches).toBeGreaterThan(0);
    expect(res.body.pending_verifications).toBeGreaterThanOrEqual(0);
    expect(res.body.pending_verifications).toBeLessThanOrEqual(res.body.influencers);
    expect((await request(ctx.http()).get('/v1/admin/stats').set(headers(seed.ownerToken, seed.brandId))).status).toBe(403);
  });

  it('answers one organization with its registration date, its owner and its counts', async () => {
    const [brand] = await ctx.db
      .select({ organizationId: schema.brands.organizationId, name: schema.brands.name })
      .from(schema.brands)
      .limit(1);
    const res = await request(ctx.http()).get(`/v1/admin/organizations/${brand.organizationId}`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: brand.organizationId,
      name: expect.any(String),
      createdAt: expect.any(String),
      owner: { id: expect.any(String), name: expect.any(String), email: expect.any(String) },
      brandCount: expect.any(Number),
      branchCount: expect.any(Number),
      campaignCount: expect.any(Number),
    });
    // The counts are the whole set, not a page: the brand count agrees with the filtered list's total.
    const brands = await request(ctx.http()).get(`/v1/admin/brands?pageSize=1&organizationId=${brand.organizationId}`).set(admin());
    expect(res.body.brandCount).toBe(brands.body.total);
    // The commercial fields are part of this read now. Two are stored on the organization and two are
    // computed, and the seeded organization has filled in neither stored one, so both read null while
    // the keys are still present: a missing key is a field the console cannot draw at all.
    expect(res.body.commercialRegister).toBeNull();
    expect(res.body.accountManager).toBeNull();
    // Spend is a row per currency and never one total, so an organization with no settlements answers
    // with an empty list rather than a zero that would look like a sum across currencies.
    expect(res.body.totalSpend).toEqual([]);
    // Growth is computed, so it is asserted as a shape: the seed has campaigns with readings on both
    // sides of them, and a number here would be a fixture pretending to be a calculation.
    expect(Object.keys(res.body.brandGrowth).sort()).toEqual(['afterAvg', 'beforeAvg', 'campaigns', 'deltaAvg']);

    expect((await request(ctx.http()).get(`/v1/admin/organizations/${randomUUID()}`).set(admin())).status).toBe(404);
    expect((await request(ctx.http()).get('/v1/admin/organizations/nope').set(admin())).status).toBe(400);
  });

  it('lists organizations, brands and branches with their counts', async () => {
    const orgs = await request(ctx.http()).get('/v1/admin/organizations').set(admin());
    expect(orgs.status).toBe(200);
    expect(orgs.body.items.length).toBeGreaterThan(0);
    expect(orgs.body.total).toBeGreaterThanOrEqual(orgs.body.items.length);
    expect(orgs.body.items[0]).toMatchObject({ name: expect.any(String), brandCount: expect.any(Number), branchCount: expect.any(Number) });

    const brands = await request(ctx.http()).get('/v1/admin/brands').set(admin());
    expect(brands.status).toBe(200);
    expect(brands.body.total).toBeGreaterThanOrEqual(brands.body.items.length);
    expect(brands.body.items[0]).toMatchObject({ organizationName: expect.any(String), currencies: expect.any(Array) });

    const branches = await request(ctx.http()).get('/v1/admin/branches').set(admin());
    expect(branches.status).toBe(200);
    expect(branches.body.total).toBeGreaterThanOrEqual(branches.body.items.length);
    expect(branches.body.items[0]).toMatchObject({ brandName: expect.any(String), countryCode: expect.any(String) });
  });

  it('narrows the brand list to one organization, and counts the set it pages', async () => {
    const all = await request(ctx.http()).get('/v1/admin/brands?pageSize=100').set(admin());
    const sample = all.body.items[0];
    expect(sample).toBeTruthy();

    const one = await request(ctx.http()).get(`/v1/admin/brands?organizationId=${sample.organizationId}`).set(admin());
    expect(one.status).toBe(200);
    expect(one.body.items.length).toBeGreaterThan(0);
    // Every row belongs to the organization that was asked for, and the total counts that same set.
    expect(one.body.items.every((item: any) => item.organizationId === sample.organizationId)).toBe(true);
    expect(one.body.total).toBe(all.body.items.filter((item: any) => item.organizationId === sample.organizationId).length);

    // An organization with no brands answers with an empty page rather than with everything, which is
    // what proves the filter is applied and not quietly dropped.
    const none = await request(ctx.http()).get(`/v1/admin/brands?organizationId=${randomUUID()}`).set(admin());
    expect(none.body.total).toBe(0);
    expect(none.body.items).toHaveLength(0);

    // A value that is not an organization id is refused, not ignored.
    const bad = await request(ctx.http()).get('/v1/admin/brands?organizationId=nope').set(admin());
    expect(bad.status).toBe(400);
  });

  it('narrows the branch list to one organization, and counts the set it pages', async () => {
    const all = await request(ctx.http()).get('/v1/admin/branches?pageSize=100').set(admin());
    const sample = all.body.items[0];
    expect(sample).toBeTruthy();

    // The organization the sample branch belongs to, read from the database rather than from the row.
    const [brand] = await ctx.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.name, sample.brandName));
    const one = await request(ctx.http()).get(`/v1/admin/branches?pageSize=100&organizationId=${brand.organizationId}`).set(admin());
    expect(one.status).toBe(200);
    expect(one.body.items.length).toBeGreaterThan(0);
    expect(one.body.items.every((item: any) => item.organizationName === sample.organizationName)).toBe(true);
    // The count is that organization's branches, not the page's length.
    expect(one.body.total).toBeGreaterThanOrEqual(one.body.items.length);

    // An organization with no branches answers empty rather than with everything: the filter is applied.
    const none = await request(ctx.http()).get(`/v1/admin/branches?organizationId=${randomUUID()}`).set(admin());
    expect(none.body.total).toBe(0);
    expect(none.body.items).toHaveLength(0);

    const bad = await request(ctx.http()).get('/v1/admin/branches?organizationId=nope').set(admin());
    expect(bad.status).toBe(400);
  });

  it('pages the branch list without repeating a row', async () => {
    const all = await request(ctx.http()).get('/v1/admin/branches?pageSize=100').set(admin());
    const total = all.body.total;
    expect(total).toBeGreaterThan(1);
    const ids: string[] = [];
    for (let page = 1; page <= total; page += 1) {
      const res = await request(ctx.http()).get(`/v1/admin/branches?pageSize=1&page=${page}`).set(admin());
      expect(res.body.total).toBe(total);
      expect(res.body.items).toHaveLength(1);
      ids.push(res.body.items[0].id);
    }
    expect(new Set(ids).size).toBe(total);
  });

  it('pages the brand list without repeating a row', async () => {
    const all = await request(ctx.http()).get('/v1/admin/brands?pageSize=100').set(admin());
    const total = all.body.total;
    expect(total).toBeGreaterThan(1);
    const ids: string[] = [];
    for (let page = 1; page <= total; page += 1) {
      const res = await request(ctx.http()).get(`/v1/admin/brands?pageSize=1&page=${page}`).set(admin());
      expect(res.body.total).toBe(total);
      expect(res.body.items).toHaveLength(1);
      ids.push(res.body.items[0].id);
    }
    expect(new Set(ids).size).toBe(total);
  });

  it('pages the organization list without repeating a row', async () => {
    const all = await request(ctx.http()).get('/v1/admin/organizations?pageSize=100').set(admin());
    const total = all.body.total;
    expect(total).toBeGreaterThan(1);
    const ids: string[] = [];
    for (let page = 1; page <= total; page += 1) {
      const res = await request(ctx.http()).get(`/v1/admin/organizations?pageSize=1&page=${page}`).set(admin());
      expect(res.body.total).toBe(total);
      expect(res.body.items).toHaveLength(1);
      ids.push(res.body.items[0].id);
    }
    expect(new Set(ids).size).toBe(total);
  });

  it('pages and filters the influencer registry', async () => {
    const page = await request(ctx.http()).get('/v1/admin/influencers?page=1&pageSize=5').set(admin());
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(5);
    expect(page.body.total).toBe(24);

    const verified = await request(ctx.http()).get('/v1/admin/influencers?isVerified=true&pageSize=100').set(admin());
    expect(verified.status).toBe(200);
    // The count before `every`: an empty list satisfies every() and would hide a filter that returned
    // nothing at all.
    expect(verified.body.items.length).toBeGreaterThan(0);
    expect(verified.body.items.every((row: any) => row.isVerified === true)).toBe(true);

    const licensed = await request(ctx.http()).get('/v1/admin/influencers?licenseStatus=VERIFIED&pageSize=100').set(admin());
    expect(licensed.body.items.length).toBeGreaterThan(0);
    expect(licensed.body.items.every((row: any) => row.licenseStatus === 'VERIFIED')).toBe(true);

    const searched = await request(ctx.http()).get('/v1/admin/influencers?q=zzz-no-such-name').set(admin());
    expect(searched.body.total).toBe(0);
    expect(searched.body.items).toHaveLength(0);

    const badQuery = await request(ctx.http()).get('/v1/admin/influencers?isVerified=maybe').set(admin());
    expect(badQuery.status).toBe(400);
  });

  it('verifies an influencer and records licensing', async () => {
    const list = await request(ctx.http()).get('/v1/admin/influencers?pageSize=1').set(admin());
    const id = list.body.items[0].id;

    const verified = await request(ctx.http()).patch(`/v1/admin/influencers/${id}`).set(admin()).send({
      isVerified: true,
      licenseStatus: 'VERIFIED',
      licenseNumber: 'EG-12345',
      licenseIssuer: 'نقابة المهن التمثيلية',
      licenseExpiresOn: '2027-06-30',
      licenseDocumentKey: 'influencers/licence/eg-12345.pdf',
      hasLicense: true,
      licenseCategory: 'TRUSTED_INDIVIDUAL_A',
      hasRate: true,
      minVoucherValue: 25000,
      collaborationTypes: ['PAID_CAMPAIGNS', 'VOUCHERS'],
    });
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      isVerified: true,
      licenseStatus: 'VERIFIED',
      licenseNumber: 'EG-12345',
      // The three facts that make the number checkable: who issued it, when it stops being one, and the
      // document itself. A number alone is a claim nobody can verify.
      licenseIssuer: 'نقابة المهن التمثيلية',
      licenseExpiresOn: '2027-06-30',
      licenseDocumentKey: 'influencers/licence/eg-12345.pdf',
      // The two switches and the codes the frames draw: a profile with no rate is not a profile with a rate of
      // zero, so the switch is the fact and the number is what it gates.
      hasLicense: true,
      licenseCategory: 'TRUSTED_INDIVIDUAL_A',
      hasRate: true,
      minVoucherValue: 25000,
      collaborationTypes: ['PAID_CAMPAIGNS', 'VOUCHERS'],
    });

    const hidden = await request(ctx.http()).patch(`/v1/admin/influencers/${id}`).set(admin()).send({ isVisible: false });
    expect(hidden.body.isVisible).toBe(false);

    const empty = await request(ctx.http()).patch(`/v1/admin/influencers/${id}`).set(admin()).send({});
    expect(empty.status).toBe(400);

    const badStatus = await request(ctx.http()).patch(`/v1/admin/influencers/${id}`).set(admin()).send({ licenseStatus: 'MAYBE' });
    expect(badStatus.status).toBe(400);

    // درجة المصداقية is retired: the patch schema no longer carries it, so sending it alone is the
    // empty patch above and is refused for that reason, not as an out-of-range score.
    const retiredScore = await request(ctx.http()).patch(`/v1/admin/influencers/${id}`).set(admin()).send({ credibilityScore: 101 });
    expect(retiredScore.status).toBe(400);

    const missing = await request(ctx.http()).patch('/v1/admin/influencers/00000000-0000-4000-8000-000000000000').set(admin()).send({ isVerified: true });
    expect(missing.status).toBe(404);

    const forbidden = await request(ctx.http()).patch(`/v1/admin/influencers/${id}`).set(headers(seed.ownerToken, seed.brandId)).send({ isVerified: true });
    expect(forbidden.status).toBe(403);
  });

  it('lists one page of campaigns and filters by status', async () => {
    const all = await request(ctx.http()).get('/v1/admin/campaigns').set(admin());
    expect(all.status).toBe(200);
    expect(all.body.items.length).toBeGreaterThan(0);
    expect(all.body.total).toBeGreaterThanOrEqual(all.body.items.length);
    expect(all.body.items[0]).toMatchObject({ brandName: expect.any(String), invitationCount: expect.any(Number) });

    const active = await request(ctx.http()).get('/v1/admin/campaigns?status=ACTIVE').set(admin());
    // The count first: `every` over an empty list is true, so without this the filter could return
    // nothing at all and the assertion would still pass.
    expect(active.body.items.length).toBeGreaterThan(0);
    expect(active.body.items.every((row: any) => row.status === 'ACTIVE')).toBe(true);
    expect(active.body.total).toBe(active.body.items.length);
  });

  it('pages campaigns, and a status tab with its own rows returns only those rows', async () => {
    const [late] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: seed.brandId, name: 'حملة بانتظار الدفع', status: 'AWAITING_PAYMENT', currency: 'EGP', budget: 100 })
      .returning();

    const first = await request(ctx.http()).get('/v1/admin/campaigns?page=1&pageSize=1').set(admin());
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.total).toBeGreaterThan(1);
    expect(first.body.page).toBe(1);
    expect(first.body.pageSize).toBe(1);

    const second = await request(ctx.http()).get('/v1/admin/campaigns?page=2&pageSize=1').set(admin());
    // Two pages of one must not hand back the same row: without the offset the second page repeats
    // the first, which is what a screen reads as a list that cannot move.
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);

    const paying = await request(ctx.http()).get('/v1/admin/campaigns?status=AWAITING_PAYMENT').set(admin());
    expect(paying.body.items.map((row: any) => row.id)).toContain(late.id);
    expect(paying.body.items.every((row: any) => row.status === 'AWAITING_PAYMENT')).toBe(true);
    expect(paying.body.total).toBe(paying.body.items.length);
  });

  it('pages the coverage queue without repeating a row', async () => {
    // The seed carries one pending coverage; a queue of one cannot show a second page, so the case
    // adds a second submission of its own rather than passing on a list too short to page.
    const [seeded] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.status, 'PENDING'));
    await ctx.db.insert(schema.coverages).values({
      invitationId: seeded.invitationId,
      platform: seeded.platform,
      format: seeded.format,
      deliverableKey: 'paging-second-piece',
      url: seeded.url,
      status: 'PENDING',
    });

    const first = await request(ctx.http()).get('/v1/admin/coverages?page=1&pageSize=1').set(admin());
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.total).toBeGreaterThan(1);

    const second = await request(ctx.http()).get('/v1/admin/coverages?page=2&pageSize=1').set(admin());
    // A queue reads oldest first, so the second page is the next submission, never the same one again:
    // without the offset the reviewer decides the same row twice and never reaches the rest.
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
  });

  it('filters the coverage queue by platform', async () => {
    const all = await request(ctx.http()).get('/v1/admin/coverages').set(admin());
    const platform = all.body.items[0].platform;

    const filtered = await request(ctx.http()).get(`/v1/admin/coverages?platform=${platform}`).set(admin());
    expect(filtered.status).toBe(200);
    expect(filtered.body.items.length).toBeGreaterThan(0);
    expect(filtered.body.items.every((row: any) => row.platform === platform)).toBe(true);
    expect(filtered.body.total).toBe(filtered.body.items.length);

    const unknown = await request(ctx.http()).get('/v1/admin/coverages?platform=MYSPACE').set(admin());
    expect(unknown.status).toBe(200);
    expect(unknown.body.total).toBe(all.body.total);
    expect(unknown.body.items.length).toBe(all.body.items.length);
  });

  it('flags a replaced coverage and refuses to decide it', async () => {
    const queue = await request(ctx.http()).get('/v1/admin/coverages').set(admin());
    // The last row, so the case below still has its own decidable row to work with.
    const target = queue.body.items[queue.body.items.length - 1];
    const [original] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, target.id));
    // A resubmission for the same deliverable, written the way the influencer's submit writes one.
    await ctx.db.insert(schema.coverages).values({
      invitationId: original.invitationId,
      platform: original.platform,
      format: original.format,
      deliverableKey: original.deliverableKey,
      supersedesId: original.id,
      url: original.url,
      status: 'PENDING',
    });

    const after = await request(ctx.http()).get('/v1/admin/coverages').set(admin());
    const replaced = after.body.items.find((row: any) => row.id === target.id);
    expect(replaced?.superseded, 'the row a later submission replaced has to say so in the queue').toBe(true);
    // The replacement is the row that decides the deliverable, so it is the only one marked current.
    expect(after.body.items.filter((row: any) => row.superseded).length).toBe(1);

    const refused = await request(ctx.http()).patch(`/v1/admin/coverages/${target.id}`).set(admin()).send({ status: 'APPROVED' });
    expect(refused.status, 'a replaced coverage must not be decidable, whatever the caller sends').toBe(409);
  });

  it('moderates the coverage queue', async () => {
    const queue = await request(ctx.http()).get('/v1/admin/coverages').set(admin());
    expect(queue.status).toBe(200);
    expect(queue.body.items.length).toBeGreaterThan(0);
    expect(queue.body.items.every((row: any) => row.status === 'PENDING')).toBe(true);

    // A row a later submission replaced is in this queue too, and it is not decidable: the case has to
    // pick a current row rather than whichever one the queue happens to list first.
    const target = queue.body.items.find((row: any) => !row.superseded);
    const approved = await request(ctx.http()).patch(`/v1/admin/coverages/${target.id}`).set(admin()).send({ status: 'APPROVED', feedback: 'Looks good' });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'APPROVED', feedback: 'Looks good' });

    const remaining = await request(ctx.http()).get('/v1/admin/coverages').set(admin());
    expect(remaining.body.items.find((row: any) => row.id === target.id)).toBeUndefined();
    const approvedList = await request(ctx.http()).get('/v1/admin/coverages?status=APPROVED').set(admin());
    expect(approvedList.body.items.some((row: any) => row.id === target.id)).toBe(true);

    const badStatus = await request(ctx.http()).patch(`/v1/admin/coverages/${target.id}`).set(admin()).send({ status: 'PENDING' });
    expect(badStatus.status).toBe(400);

    const missing = await request(ctx.http()).patch('/v1/admin/coverages/00000000-0000-4000-8000-000000000000').set(admin()).send({ status: 'REJECTED' });
    expect(missing.status).toBe(404);
  });

  it('stores the country and platform matrix', async () => {
    const before = await request(ctx.http()).get('/v1/admin/matrix').set(admin());
    expect(before.status).toBe(200);
    expect(before.body.countries.map((c: any) => c.code)).toEqual(['EG', 'SA']);

    const updated = await request(ctx.http()).put('/v1/admin/matrix').set(admin()).send({
      countries: [
        { code: 'EG', platforms: ['INSTAGRAM', 'TIKTOK'] },
        { code: 'SA', platforms: ['SNAPCHAT'] },
      ],
    });
    expect(updated.status).toBe(200);
    const reread = await request(ctx.http()).get('/v1/admin/matrix').set(admin());
    expect(reread.body.countries[0].platforms).toEqual(['INSTAGRAM', 'TIKTOK']);

    const duplicate = await request(ctx.http()).put('/v1/admin/matrix').set(admin()).send({
      countries: [
        { code: 'EG', platforms: ['TIKTOK'] },
        { code: 'EG', platforms: ['SNAPCHAT'] },
      ],
    });
    expect(duplicate.status).toBe(400);

    const unknownPlatform = await request(ctx.http()).put('/v1/admin/matrix').set(admin()).send({ countries: [{ code: 'EG', platforms: ['MYSPACE'] }] });
    expect(unknownPlatform.status).toBe(400);
  });

  it('stores taxonomies and rejects unknown values', async () => {
    const before = await request(ctx.http()).get('/v1/admin/taxonomies').set(admin());
    expect(before.status).toBe(200);
    expect(before.body.categories).toContain('BEAUTY');
    expect(before.body.platforms).toContain('TIKTOK');

    const updated = await request(ctx.http()).put('/v1/admin/taxonomies').set(admin()).send({
      categories: ['BEAUTY', 'FASHION', 'PETS'],
      contentProfiles: ['PHOTO', 'VIDEO'],
      platforms: ['INSTAGRAM', 'TIKTOK'],
      genders: ['FEMALE', 'MALE'],
    });
    expect(updated.status).toBe(200);
    expect((await request(ctx.http()).get('/v1/admin/taxonomies').set(admin())).body.categories).toContain('PETS');

    const bad = await request(ctx.http()).put('/v1/admin/taxonomies').set(admin()).send({
      categories: [],
      contentProfiles: ['PHOTO'],
      platforms: ['MYSPACE'],
      genders: ['FEMALE'],
    });
    expect(bad.status).toBe(400);
  });
});
