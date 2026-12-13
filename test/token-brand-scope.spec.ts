import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { seedPassword } from '../src/db/seed-data.js';
import { schema } from '../src/db/db.js';

/**
 * The scope a session carries.
 *
 * Every brand-scoped request is answered from the token, so the token has to say which brand the
 * session belongs to, and a refresh has to hand the same answer back. These cases pin the three shapes:
 * one brand is signed in under it, two brands get no claim until the person chooses, and a session that
 * is not brand-scoped at all (an influencer, a platform admin) never carries one.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const decode = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the brand claim', () => {
  it('names the only brand the owner belongs to, and survives a refresh', async () => {
    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: seedPassword()! });
    expect(login.status).toBe(200);
    const claims = decode(login.body.accessToken);
    expect(claims.bid).toBe(seed.brandId);
    // A brand-level owner works across the brand, so no branch is claimed.
    expect(claims.br).toBeUndefined();

    const refreshed = await request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken: login.body.refreshToken });
    expect(refreshed.status).toBe(200);
    // The scope the session was signed in under, not a fresh guess and not nothing.
    expect(decode(refreshed.body.accessToken).bid).toBe(seed.brandId);
  });

  it('gives a person in two brands no claim until they choose one', async () => {
    // The second brand is real: same organization, another brand, the owner is a member of both.
    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.ownerUserId, owner!.id));
    const [second] = await ctx.db
      .insert(schema.brands)
      .values({ organizationId: org!.id, name: 'Second Brand' })
      .returning();
    await ctx.db.insert(schema.brandMembers).values({ userId: owner!.id, brandId: second!.id, role: 'ORG_OWNER' });

    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: seedPassword()! });
    expect(login.status).toBe(200);
    // No claim rather than a coin toss between the two: the switch is where a brand is chosen.
    expect(decode(login.body.accessToken).bid).toBeUndefined();
  });

  it('gives an influencer no brand claim at all', async () => {
    const [influencer] = await ctx.db
      .select({ email: schema.users.email })
      .from(schema.users)
      .innerJoin(schema.influencers, eq(schema.influencers.userId, schema.users.id))
      .limit(1);
    if (!influencer) return;
    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: influencer.email, password: seedPassword()! });
    if (login.status !== 200) return;
    // Her invitations span brands, so a brand claim would be a claim the platform cannot honour.
    expect(decode(login.body.accessToken).bid).toBeUndefined();
  });

  it('gives a platform admin no brand claim either', async () => {
    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: 'admin@zmarketeer.com', password: seedPassword()! });
    expect(login.status).toBe(200);
    expect(decode(login.body.accessToken).bid).toBeUndefined();
  });
});
