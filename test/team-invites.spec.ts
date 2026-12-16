import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('team invites', () => {
  it('refuses a second pending invite for the same address, and names the first', async () => {
    const first = await request(ctx.http()).post('/v1/brand/team/invites').set(brand()).send({ email: 'new.person@example.com', role: 'BRAND_MANAGER' });
    expect(first.status).toBe(201);

    const second = await request(ctx.http()).post('/v1/brand/team/invites').set(brand()).send({ email: 'NEW.PERSON@example.com', role: 'BRAND_MANAGER' });
    expect(second.status).toBe(409);
    expect(second.body.invite).toMatchObject({ id: first.body.id, email: 'new.person@example.com' });

    const rows = await ctx.db.select().from(schema.teamInvites).where(eq(schema.teamInvites.brandId, seed.brandId));
    expect(rows.filter((row) => row.email === 'new.person@example.com')).toHaveLength(1);
  });

  it('previews an invite by its token, before anyone accepts', async () => {
    const created = await request(ctx.http()).post('/v1/brand/team/invites').set(brand()).send({ email: 'preview@example.com', role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });
    const preview = await request(ctx.http()).get(`/v1/auth/invites/${created.body.token}`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ email: 'preview@example.com', role: 'BRANCH_STAFF', used: false, expired: false });
    expect(preview.body.brandName).toBeTruthy();
    expect(preview.body.organizationName).toBeTruthy();
  });

  it('reports an expired invite as expired, and an unknown token as missing', async () => {
    const created = await request(ctx.http()).post('/v1/brand/team/invites').set(brand()).send({ email: 'late@example.com', role: 'BRAND_MANAGER' });
    await ctx.db.update(schema.teamInvites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.teamInvites.id, created.body.id));

    const preview = await request(ctx.http()).get(`/v1/auth/invites/${created.body.token}`);
    expect(preview.body).toMatchObject({ expired: true, used: false });

    const accept = await request(ctx.http()).post(`/v1/auth/invites/${created.body.token}/accept`).send({ fullName: 'Late Person', password: 'Password123!' });
    expect(accept.status).toBe(403);

    const missing = await request(ctx.http()).get('/v1/auth/invites/not-a-real-token');
    expect(missing.status).toBe(404);
  });

  it('mints the joined brand into the token an accepted invite returns', async () => {
    // An accepted invite lands a person inside a brand, so the session it hands back has to say so.
    // A claimless one is refused by every brand route until something switches it, which is the API
    // answering "no brand" to a request that has one.
    const created = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(brand())
      .send({ email: 'scoped.joiner@example.com', role: 'BRAND_MANAGER' });
    const accepted = await request(ctx.http())
      .post(`/v1/auth/invites/${created.body.token}/accept`)
      .send({ fullName: 'Scoped Joiner', password: 'Password123!' });
    expect(accepted.status).toBe(200);

    const claims = JSON.parse(Buffer.from(accepted.body.accessToken.split('.')[1], 'base64url').toString()) as {
      bid?: string;
      br?: string;
    };
    expect(claims.bid).toBe(seed.brandId);
    // A brand-level member works across the brand, so no branch travels with the session.
    expect(claims.br).toBeUndefined();

    // The property, not the claim: the token reads the brand's data with nothing else sent.
    const list = await request(ctx.http())
      .get('/v1/brand/campaigns')
      .set({ Authorization: `Bearer ${accepted.body.accessToken}` });
    expect(list.status).toBe(200);
  });

  it('carries the branch for a branch staff member invited to exactly one', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(brand())
      .send({ email: 'scoped.staff@example.com', role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });
    const accepted = await request(ctx.http())
      .post(`/v1/auth/invites/${created.body.token}/accept`)
      .send({ fullName: 'Scoped Staff', password: 'Password123!' });
    expect(accepted.status).toBe(200);

    const claims = JSON.parse(Buffer.from(accepted.body.accessToken.split('.')[1], 'base64url').toString()) as {
      bid?: string;
      br?: string;
    };
    expect(claims.bid).toBe(seed.brandId);
    expect(claims.br).toBe(seed.branchIds[0]);
  });

  it('marks an invite used once it is accepted, so a second accept is refused', async () => {
    const created = await request(ctx.http()).post('/v1/brand/team/invites').set(brand()).send({ email: 'joiner@example.com', role: 'BRAND_MANAGER' });
    const accepted = await request(ctx.http()).post(`/v1/auth/invites/${created.body.token}/accept`).send({ fullName: 'Joiner Person', password: 'Password123!' });
    expect(accepted.status).toBe(200);

    const preview = await request(ctx.http()).get(`/v1/auth/invites/${created.body.token}`);
    expect(preview.body).toMatchObject({ used: true });

    const again = await request(ctx.http()).post(`/v1/auth/invites/${created.body.token}/accept`).send({ fullName: 'Joiner Person', password: 'Password123!' });
    expect(again.status).toBe(404);
  });
});
