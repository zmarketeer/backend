import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const asOwner = () => ({ Authorization: `Bearer ${seed.ownerToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the signed-in user', () => {
  it('returns the name, email and mobile, not just an id and a role', async () => {
    const res = await request(ctx.http()).get('/v1/auth/me').set(asOwner());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ email: 'owner1@zmarketeer.com' });
    expect(res.body.fullName).toBeTruthy();
    expect(res.body).toHaveProperty('mobile');
  });

  it('sets a mobile, keeping the leading + and dropping spaces', async () => {
    const res = await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({ mobile: '+20 100 000 0000' });
    expect(res.status).toBe(200);
    expect(res.body.mobile).toBe('+201000000000');
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    expect(row.mobile).toBe('+201000000000');
  });

  it('refuses a mobile that is not digits, and keeps the stored one', async () => {
    await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({ mobile: '+201000000000' });
    const bad = await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({ mobile: 'call me' });
    expect(bad.status).toBe(400);
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    expect(row.mobile).toBe('+201000000000');
  });

  it('clears a mobile with null, and refuses an empty update', async () => {
    await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({ mobile: '+201000000000' });
    const cleared = await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({ mobile: null });
    expect(cleared.body.mobile).toBeNull();

    const empty = await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({});
    expect(empty.status).toBe(400);
  });

  it('changes the name but never the email', async () => {
    const res = await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({ fullName: 'Ahmed Zidan' });
    expect(res.body).toMatchObject({ fullName: 'Ahmed Zidan', email: 'owner1@zmarketeer.com' });
    const attempt = await request(ctx.http()).patch('/v1/auth/me').set(asOwner()).send({ email: 'someone@else.com' });
    expect(attempt.status).toBe(400);
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    expect(row.fullName).toBe('Ahmed Zidan');
  });
});
