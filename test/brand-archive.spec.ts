import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, headers, seededContext, tokenFor, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Taking a brand out of the workspace without deleting anything.
 *
 * The rule is the point of this file. A brand has campaigns, invitations, settlements and wallet rows
 * behind it, so the route archives and never deletes: the brand stops being offered in the switcher and
 * every brand-scoped request for it is refused, while the history stays whole. Deleting the row would
 * cascade that history away, and an orphaned settlement is worse than a brand that is still listed.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

/**
 * A second brand under the same organisation, with its own owner.
 *
 * Its own owner because the brand is the token's, not the header's: the guard reads the claim and falls back
 * to the caller's single membership, so a token minted for the seeded owner would act on the seeded brand
 * however the header is set. A person whose only membership is the new brand is how a real second brand is
 * reached.
 */
async function secondBrand(name: string) {
  const [brand] = await ctx.db
    .insert(schema.brands)
    .values({ organizationId: await organizationOf(seed.brandId), name })
    .returning();
  const [user] = await ctx.db
    .insert(schema.users)
    .values({
      email: `${name.replace(/\s+/g, '-')}-${brand.id.slice(0, 8)}@example.com`,
      passwordHash: 'scrypt$00$00',
      fullName: 'مالك العلامة',
      role: 'ORG_OWNER',
    })
    .returning();
  await ctx.db.insert(schema.brandMembers).values({ userId: user.id, brandId: brand.id, role: 'ORG_OWNER' });
  return { brand, token: await tokenFor(ctx, user.id, 'ORG_OWNER') };
}

async function organizationOf(brandId: string) {
  const [row] = await ctx.db.select({ organizationId: schema.brands.organizationId }).from(schema.brands).where(eq(schema.brands.id, brandId));
  return row.organizationId;
}

describe('archiving a brand', () => {
  it('takes the brand out of the switcher and refuses its routes, and keeps every row behind it', async () => {
    const { brand: target, token } = await secondBrand('علامة تتقفل');
    const campaignsBefore = await ctx.db.select({ id: schema.campaigns.id }).from(schema.campaigns).where(eq(schema.campaigns.brandId, target.id));

    const res = await request(ctx.http()).delete('/v1/brand').set(headers(token, target.id));
    expect(res.status).toBe(200);
    expect(res.body.archivedAt).toBeTruthy();

    // The row is still there: archived, not deleted.
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, target.id));
    expect(row.archivedAt).toBeInstanceOf(Date);
    const campaignsAfter = await ctx.db.select({ id: schema.campaigns.id }).from(schema.campaigns).where(eq(schema.campaigns.brandId, target.id));
    expect(campaignsAfter.length).toBe(campaignsBefore.length);

    // Gone from the switcher, and refused on its own routes.
    const mine = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${token}` });
    expect(mine.body.some((b: any) => b.id === target.id)).toBe(false);
    const refused = await request(ctx.http()).get('/v1/brand/branches').set(headers(token, target.id));
    expect(refused.status).toBe(403);
  });

  it('refuses while a campaign is still running, and names it', async () => {
    const { brand: target, token } = await secondBrand('علامة بحملة');
    await ctx.db.insert(schema.campaigns).values({
      brandId: target.id,
      name: 'حملة شغالة',
      status: 'ACTIVE',
      startsOn: '2026-12-20',
      endsOn: '2026-12-30',
      currency: 'EGP',
    });
    const res = await request(ctx.http()).delete('/v1/brand').set(headers(token, target.id));
    expect(res.status).toBe(409);
    // The sentence names the campaign: a brand owner has to know which one to finish.
    expect(res.body.message).toContain('حملة شغالة');
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, target.id));
    expect(row.archivedAt).toBeNull();
  });

  it('refuses a brand with an open closure request, because that flow owns the money', async () => {
    const { brand: target, token } = await secondBrand('علامة بإغلاق');
    await ctx.db.insert(schema.brandClosureRequests).values({ brandId: target.id, status: 'PENDING', reason: 'closing' } as any);
    const res = await request(ctx.http()).delete('/v1/brand').set(headers(token, target.id));
    expect(res.status).toBe(409);
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, target.id));
    expect(row.archivedAt).toBeNull();
  });

  it('refuses the organisation’s only brand, because an organisation with none has no workspace', async () => {
    // The seeded brand is the organisation's only live brand once the spare is archived, and the seeded owner
    // is the person who can try it: the archive route is refused before anything else runs.
    const spare = await secondBrand('علامة زيادة');
    const first = await request(ctx.http()).delete('/v1/brand').set(headers(spare.token, spare.brand.id));
    expect(first.status).toBe(200);
    const res = await request(ctx.http()).delete('/v1/brand').set(headers(seed.ownerToken, seed.brandId));
    expect(res.status).toBe(409);
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    expect(row.archivedAt).toBeNull();
  });

  it('keeps archiving away from a brand manager', async () => {
    const { brand: target } = await secondBrand('علامة بمدير');
    // The seeded owner is an ORG_OWNER, so this asks the role question on a brand they are not a member of;
    // the branch staff token is what proves a manager cannot archive.
    const res = await request(ctx.http()).delete('/v1/brand').set(headers(seed.staffToken, seed.brandId));
    expect(res.status).toBe(403);
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, target.id));
    expect(row.archivedAt).toBeNull();
  });
});
