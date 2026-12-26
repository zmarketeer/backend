import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, headers, seededContext, tokenFor, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The two newer roles, at their boundaries.
 *
 * The frame draws three roles - account, marketing, finance - and the product had two of them. What matters
 * about a role is not that it exists but where it stops, so these cases walk each role up to the wall and
 * check that the wall is where the mapping says it is: marketing cannot reach the money, finance cannot
 * reach the campaign's editing, and neither can reach the team or archive the brand.
 *
 * Both roles are added to `user_role` by migration 0128; the routes are the policy, one guard at a time.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let marketingToken: string;
let financeToken: string;
let campaignId: string;

const asMarketing = () => headers(marketingToken, seed.brandId);
const asFinance = () => headers(financeToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  // Members with the new roles, minted the way the product mints them: a membership row and a token carrying
  // the role. The seeded brand already has an owner, so these are additions rather than replacements.
  const make = async (email: string, role: 'MARKETING_MANAGER' | 'FINANCE_MANAGER') => {
    const [user] = await ctx.db
      .insert(schema.users)
      .values({ email, passwordHash: 'scrypt$00$00', fullName: role === 'MARKETING_MANAGER' ? 'مسؤول التسويق' : 'مسؤول المالية', role })
      .returning();
    await ctx.db.insert(schema.brandMembers).values({ userId: user.id, brandId: seed.brandId, role });
    return tokenFor(ctx, user.id, role);
  };
  marketingToken = await make('marketing@example.com', 'MARKETING_MANAGER');
  financeToken = await make('finance@example.com', 'FINANCE_MANAGER');

  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(headers(seed.ownerToken, seed.brandId))
    .send({ name: 'حملة الحدود', startsOn: '2027-01-05', endsOn: '2027-01-20', budget: 40_000, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  campaignId = created.body.id;
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('marketing', () => {
  it('runs campaigns and content', async () => {
    const list = await request(ctx.http()).get('/v1/brand/campaigns').set(asMarketing());
    expect(list.status).toBe(200);
    const one = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(asMarketing());
    expect(one.status).toBe(200);
    const edit = await request(ctx.http()).patch(`/v1/brand/campaigns/${campaignId}`).set(asMarketing()).send({ name: 'حملة الحدود ٢' });
    expect(edit.status).toBe(200);
    const discovery = await request(ctx.http()).post('/v1/brand/influencers/search').set(asMarketing()).send({});
    expect(discovery.status).toBeLessThan(400);
  });

  it('cannot reach the money', async () => {
    const billing = await request(ctx.http()).get('/v1/brand/billing-summary').set(asMarketing());
    expect(billing.status).toBe(403);
    const wallet = await request(ctx.http()).get('/v1/brand/wallet').set(asMarketing());
    expect(wallet.status).toBe(403);
    const pay = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/payment`).set(asMarketing()).send({});
    expect(pay.status).toBe(403);
    // Approving a price commits money, so it is finance's call even though the campaign is marketing's.
    const settlements = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/settlements`).set(asMarketing());
    expect(settlements.status).toBe(403);
  });

  it('cannot reach the team, the brand profile, or the archive', async () => {
    expect((await request(ctx.http()).get('/v1/brand/team/roster').set(asMarketing())).status).toBe(403);
    expect((await request(ctx.http()).patch('/v1/brand/profile').set(asMarketing()).send({ registryNumber: '1' })).status).toBe(403);
    expect((await request(ctx.http()).delete('/v1/brand').set(asMarketing())).status).toBe(403);
  });
});

describe('finance', () => {
  it('reaches the money: billing, the wallet, payments and settlements', async () => {
    expect((await request(ctx.http()).get('/v1/brand/billing-summary').set(asFinance())).status).toBe(200);
    expect((await request(ctx.http()).get('/v1/brand/wallet').set(asFinance())).status).toBe(200);
    expect((await request(ctx.http()).get('/v1/brand/campaigns').set(asFinance())).status).toBe(200);
    expect((await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/settlements`).set(asFinance())).status).toBe(200);
    expect((await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/payment`).set(asFinance())).status).toBe(200);
  });

  it('cannot edit a campaign, invite anybody, or touch the team', async () => {
    const edit = await request(ctx.http()).patch(`/v1/brand/campaigns/${campaignId}`).set(asFinance()).send({ name: 'من المالية' });
    expect(edit.status).toBe(403);
    const invite = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(asFinance())
      .send({ influencerIds: [] });
    expect(invite.status).toBe(403);
    expect((await request(ctx.http()).get('/v1/brand/team/roster').set(asFinance())).status).toBe(403);
    expect((await request(ctx.http()).delete('/v1/brand').set(asFinance())).status).toBe(403);
  });
});

describe('the roles are assignable', () => {
  it('lets an owner invite somebody as marketing or finance, and stores the role', async () => {
    const invited = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ email: 'new-marketing@example.com', role: 'MARKETING_MANAGER' });
    expect(invited.status).toBe(201);

    const [row] = await ctx.db
      .select({ role: schema.teamInvites.role })
      .from(schema.teamInvites)
      .where(and(eq(schema.teamInvites.brandId, seed.brandId), eq(schema.teamInvites.email, 'new-marketing@example.com')));
    // Stored as the role itself, not silently folded back into a manager: an invite that says marketing and
    // becomes a manager on acceptance would be the quietest permission bug in the product.
    expect(row.role).toBe('MARKETING_MANAGER');
  });
});
