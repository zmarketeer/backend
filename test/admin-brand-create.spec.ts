import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, login, seededContext, type TestCtx } from './helpers.js';

/**
 * A second brand for a client that already has one.
 *
 * The console owns this because a brand carries money: its branches' country decides the currency every
 * campaign under it is priced and paid in. So the platform creates it, and the client's owner is put in
 * it in the same transaction, because a brand nobody can sign in to is a brand that exists only in the
 * database.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let organizationId: string;

const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  const [org] = await ctx.db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .innerJoin(schema.brands, eq(schema.brands.organizationId, schema.organizations.id))
    .where(eq(schema.brands.id, seed.brandId));
  organizationId = org.id;
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('creating a brand under an organization', () => {
  it('creates the brand, its default branch in the country currency, and the owner who can sign in to it', async () => {
    const res = await request(ctx.http())
      .post(`/v1/admin/organizations/${organizationId}/brands`)
      .set(asAdmin())
      .send({ name: 'Nile Home Second', countryCode: 'EG' });
    expect(res.status).toBe(201);
    expect(res.body.currency).toBe('EGP');

    const [brand] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, res.body.id));
    expect(brand.name).toBe('Nile Home Second');
    expect(brand.organizationId).toBe(organizationId);

    const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, res.body.branchId));
    expect(branch.currency).toBe('EGP');
    expect(branch.countryCode).toBe('EG');
    expect(branch.isDefault).toBe(true);

    // The client's owner is a member of the new brand, which is what makes it reachable at all.
    const [owner] = await ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const [member] = await ctx.db
      .select()
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.userId, owner.id), eq(schema.brandMembers.brandId, brand.id)));
    expect(member?.role).toBe('ORG_OWNER');

    // And the audit row is the platform's record of having created it.
    const audit = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'BRAND_CREATED'), eq(schema.auditEvents.subjectId, brand.id)));
    expect(audit).toHaveLength(1);
  });

  it('can be reached by the owner it was created for, after a switch', async () => {
    const created = await request(ctx.http())
      .post(`/v1/admin/organizations/${organizationId}/brands`)
      .set(asAdmin())
      .send({ name: 'Reachable Brand', countryCode: 'EG' });
    expect(created.status).toBe(201);

    // The owner now runs two brands, so the login carries no default claim and the switch is how they
    // say which one they are working in. The header is sent only because this build still asks for it;
    // the claim from the switch is what decides the brand.
    const pair = await login(ctx, 'owner1@zmarketeer.com');
    const switched = await request(ctx.http())
      .post('/v1/brand/session/switch')
      .send({ refreshToken: pair.refreshToken, brandId: created.body.id });
    expect(switched.status).toBe(200);
    const campaigns = await request(ctx.http())
      .get('/v1/brand/campaigns')
      .set({ Authorization: `Bearer ${switched.body.accessToken}`, 'X-Brand-Id': created.body.id });
    expect(campaigns.status).toBe(200);
  });

  it('refuses a country where campaigns cannot be launched', async () => {
    const res = await request(ctx.http())
      .post(`/v1/admin/organizations/${organizationId}/brands`)
      .set(asAdmin())
      .send({ name: 'Nowhere Brand', countryCode: 'ZZ' });
    expect(res.status).toBe(403);
  });

  it('refuses an organization that does not exist', async () => {
    const res = await request(ctx.http())
      .post('/v1/admin/organizations/11111111-1111-4111-8111-111111111111/brands')
      .set(asAdmin())
      .send({ name: 'Orphan Brand', countryCode: 'EG' });
    expect(res.status).toBe(404);
  });
});
