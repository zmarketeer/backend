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
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة الحدود', startsOn: '2027-01-05', endsOn: '2027-01-20', budget: 40_000, landingUrl: 'https://example.com/landing' });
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

  it('can approve or reject a price, because a role that cannot finish its own flow is not a role', async () => {
    // A price decision inside a budget that was already set is part of running the negotiation. The id does not
    // exist, so the answer that proves the guard let the role through is 404 rather than 403.
    const approve = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations/00000000-0000-4000-8000-000000000000/approve-price`)
      .set(asMarketing());
    expect(approve.status).toBe(404);
    const reject = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations/00000000-0000-4000-8000-000000000000/reject-price`)
      .set(asMarketing())
      .send({});
    expect(reject.status).toBe(404);
  });

  it('cannot reach the money', async () => {
    const billing = await request(ctx.http()).get('/v1/brand/billing-summary').set(asMarketing());
    expect(billing.status).toBe(403);
    const wallet = await request(ctx.http()).get('/v1/brand/wallet').set(asMarketing());
    expect(wallet.status).toBe(403);
    const pay = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/payment`).set(asMarketing()).send({});
    expect(pay.status).toBe(403);
    // A settlement is money that has moved, so marketing does not read it.
    const settlements = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/settlements`).set(asMarketing());
    expect(settlements.status).toBe(403);
  });

  it('cannot reach the team or the brand profile', async () => {
    expect((await request(ctx.http()).get('/v1/brand/team/roster').set(asMarketing())).status).toBe(403);
    expect((await request(ctx.http()).patch('/v1/brand/profile').set(asMarketing()).send({ registryNumber: '1' })).status).toBe(403);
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

  it('is refused committed budget per currency, and that is a decision rather than an accident', async () => {
    // This route carried two `@BrandRoles` decorators, and only the handler's own value is ever read, so the
    // FINANCE_ROLES on top of it was dead metadata that named a set the route does not accept. Collapsed to the one
    // that runs, and pinned here so that giving finance the read becomes a visible change rather than a decorator
    // someone drops back in and believes.
    const res = await request(ctx.http()).get('/v1/brand/budget-by-currency').set(asFinance());
    expect(res.status).toBe(403);
    // The owner still reads it, so the refusal above is about the role and not about the route being broken.
    expect((await request(ctx.http()).get('/v1/brand/budget-by-currency').set(headers(seed.ownerToken, seed.brandId))).status).toBe(200);
  });

  it('can approve a price as well, because it owns the money', async () => {
    const approve = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations/00000000-0000-4000-8000-000000000000/approve-price`)
      .set(asFinance());
    expect(approve.status).toBe(404);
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
  });
});

describe('a brand-level role, not a branch one', () => {
  it('signs in with no branch at all, and the session names the role', async () => {
    // The portal treats only BRANCH_STAFF as staff: it requires a branch for that role and takes the branch step
    // at login for that role only. Both newer roles are brand-level, so they must resolve with no branch claim.
    const me = await request(ctx.http()).get('/v1/auth/me').set(asMarketing());
    expect(me.status).toBe(200);
    expect(me.body.role).toBe('MARKETING_MANAGER');
    const financeMe = await request(ctx.http()).get('/v1/auth/me').set(asFinance());
    expect(financeMe.body.role).toBe('FINANCE_MANAGER');

    // No branch claim was minted for either, and the switcher treats them as brand-level: their branch list is
    // the brand's, not an assignment.
    const brands = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${marketingToken}` });
    expect(brands.status).toBe(200);
    expect(brands.body[0].role).toBe('MARKETING_MANAGER');
    expect(brands.body[0].branches).toBeUndefined();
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
