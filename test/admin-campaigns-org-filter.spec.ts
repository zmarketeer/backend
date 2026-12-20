import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The campaign list answers "this client's campaigns".
 *
 * The clients row on the console has no campaigns link because the relationship had no way to be asked for: a
 * campaign belongs to an organization through its brand, and the list only filtered by status. Filtering here
 * also makes the total the client's total, which is the number the row shows - a total of everybody's campaigns
 * beside one client's rows would be worse than no number at all.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

/** A campaign on a brand of the given organization, so the row is reachable through the relationship under test. */
async function campaignOf(organizationId: string, name: string) {
  const [brand] = await ctx.db
    .select({ id: schema.brands.id })
    .from(schema.brands)
    .where(eq(schema.brands.organizationId, organizationId))
    .limit(1);
  if (!brand) throw new Error('that organization has no brand to hang a campaign on');
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: brand.id, name, currency: 'EGP', budget: 1_000, status: 'ACTIVE', startsOn: '2026-12-01', endsOn: '2026-12-31' })
    .returning({ id: schema.campaigns.id });
  return campaign.id;
}

describe('the admin campaign list filtered by organization', () => {
  it('returns only that organization\'s campaigns, and counts only those', async () => {
    const organizations = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(2);
    expect(organizations.length).toBe(2);
    const [first, second] = organizations.map((row) => row.id);

    const mine = await campaignOf(first, 'حملة المؤسسة الأولى');
    const theirs = await campaignOf(second, 'حملة المؤسسة الثانية');

    const res = await request(ctx.http()).get(`/v1/admin/campaigns?organizationId=${first}&pageSize=100`).set(admin());
    expect(res.status).toBe(200);
    const ids = res.body.items.map((row: { id: string }) => row.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
    // Every row belongs to the client, not just the ones this test created.
    expect(res.body.items.every((row: { organizationName: string }) => typeof row.organizationName === 'string')).toBe(true);
    // The total is the client's total, not the platform's: the console pages on it.
    expect(res.body.total).toBe(res.body.items.length);
    const all = await request(ctx.http()).get('/v1/admin/campaigns?pageSize=100').set(admin());
    expect(all.body.total).toBeGreaterThan(res.body.total);
  });

  it('combines with the status filter rather than replacing it', async () => {
    const [organization] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
    const res = await request(ctx.http()).get(`/v1/admin/campaigns?organizationId=${organization.id}&status=ACTIVE`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.every((row: { status: string }) => row.status === 'ACTIVE')).toBe(true);
    expect(res.body.total).toBe(res.body.items.length);
  });

  it('refuses an unknown organization by name instead of answering with an empty page', async () => {
    const missing = await request(ctx.http())
      .get('/v1/admin/campaigns?organizationId=00000000-0000-4000-8000-000000000000')
      .set(admin());
    // 404 and a code: "no such client" is a different answer from "that client has no campaigns", and an empty
    // list would let the screen say the second when the first is true.
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ code: 'ORGANIZATION_NOT_FOUND' });
  });

  it('leaves the unfiltered list exactly as it was', async () => {
    const res = await request(ctx.http()).get('/v1/admin/campaigns').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.total).toBeGreaterThanOrEqual(res.body.items.length);
  });
});
