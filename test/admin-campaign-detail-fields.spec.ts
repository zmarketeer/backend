import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, dayFrom, headers, type TestCtx } from './helpers.js';

/**
 * The four fields the campaign detail screen draws and the admin response did not carry (#322).
 *
 * The frame `zmarketeer_admin_10` draws «الدول المستهدفة», «المنصات المعتمدة», «مدير الحساب المسؤول» and a code like
 * «#CMP-2048», and none of the four was in `GET /v1/admin/campaigns/{id}` - so the screen had nothing to draw while
 * the platform knew the answer. Three of them are reads of what already exists (the branches' country, the
 * deliverables' platforms, the client's account manager); the fourth is a column, because a code somebody quotes has
 * to be stored rather than recomputed.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
let campaignId: string;
let organizationId: string;
let managerId: string;
let managerName: string;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const brand = () => headers(seed.ownerToken, seed.brandId);
const detail = (id = campaignId) => request(ctx.http()).get(`/v1/admin/campaigns/${id}`).set(admin());

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());

  // A campaign with two platforms in its deliverables, so the approved-platforms read has something to be wrong about.
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({
      name: `حملة الحقول ${Math.random().toString(36).slice(2, 6)}`,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      compensation: 'CASH',
      budget: 20_000,
      paymentModel: 'CAMPAIGN_TOTAL',
      deliverables: [
        // The wizard's own lower-case strings: the read has to answer in the platform enum's case.
        { key: 'story', platform: 'instagram', format: 'story', quantity: 2 },
        { key: 'video', platform: 'tiktok', format: 'video', quantity: 1 },
      ],
      branchIds: [seed.branchIds[0]],
    });
  expect(created.status, JSON.stringify(created.body).slice(0, 400)).toBe(201);
  campaignId = created.body.id as string;

  // Who answers for the client. The account manager is the organization's, and the campaign reads it through its brand.
  const [brandRow] = await ctx.db
    .select({ organizationId: schema.brands.organizationId })
    .from(schema.brands)
    .where(eq(schema.brands.id, seed.brandId));
  organizationId = brandRow.organizationId;
  const [manager] = await ctx.db
    .select({ id: schema.users.id, name: schema.users.fullName })
    .from(schema.users)
    .where(eq(schema.users.email, 'admin@zmarketeer.com'));
  managerId = manager.id;
  managerName = manager.name;
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

describe('the four fields the detail screen draws', () => {
  it('names the country the campaign runs in, from its branches', async () => {
    const res = await detail();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const [branch] = await ctx.db
      .select({ countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(eq(schema.branches.id, seed.branchIds[0]));
    expect(res.body.targetCountries).toEqual([{ code: branch.countryCode, name: 'مصر', nameEn: 'Egypt' }]);
  });

  it('names the platforms the campaign asks for, in the case every other platform field uses', async () => {
    const res = await detail();
    expect(res.status).toBe(200);
    expect(res.body.approvedPlatforms).toEqual(['INSTAGRAM', 'TIKTOK']);
  });

  it('names the account manager of the client that owns the campaign, and null until one is assigned', async () => {
    // The org's own column, which is where the platform keeps this: one person is responsible for a client, and a
    // campaign copies of that name would be a name that goes stale.
    await ctx.db.execute(sql`update organizations set account_manager_user_id = null where id = ${organizationId}::uuid`);
    const before = await detail();
    expect(before.status).toBe(200);
    expect(before.body.accountManager).toBeNull();

    await ctx.db.execute(
      sql`update organizations set account_manager_user_id = ${managerId}::uuid where id = ${organizationId}::uuid`,
    );

    const after = await detail();
    expect(after.status).toBe(200);
    expect(after.body.accountManager).toEqual({ id: managerId, name: managerName, email: 'admin@zmarketeer.com' });
  });

  it('carries the stored code, and the brand reads the same one', async () => {
    const res = await detail();
    expect(res.status).toBe(200);
    expect(res.body.code).toMatch(/^CMP-\d+$/);

    const [row] = await ctx.db.select({ code: schema.campaigns.code }).from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
    expect(res.body.code).toBe(row.code);

    // One column, two screens: the admin detail and the brand's own detail cannot print different codes.
    const fromBrand = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
    expect(fromBrand.status).toBe(200);
    expect(fromBrand.body.code).toBe(res.body.code);
  });

  it('answers an empty platform list for a campaign written before deliverables, rather than guessing from its work', async () => {
    const [old] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: seed.brandId, name: 'حملة قديمة', currency: 'EGP', budget: 1_000, deliverables: null })
      .returning({ id: schema.campaigns.id });
    await ctx.db.insert(schema.campaignBranches).values({ campaignId: old.id, branchId: seed.branchIds[0] });

    const res = await detail(old.id);
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.approvedPlatforms).toEqual([]);
    // The country still answers: it comes from the branches, not from the deliverables.
    expect(res.body.targetCountries).toHaveLength(1);
  });
});
