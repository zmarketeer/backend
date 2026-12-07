import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx, 4);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('signup mobile', () => {
  it('stores the mobile it is given and leaves it null when it is not', async () => {
    const withMobile = await request(ctx.http())
      .post('/v1/auth/signup')
      .send({ email: 'mobile@example.com', password: 'Demo12345!', fullName: 'صاحب الحساب', organizationName: 'مؤسسة', brandName: 'براند', mobile: '+201000000001' });
    expect(withMobile.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'mobile@example.com'));
    expect(row.mobile).toBe('+201000000001');

    const without = await request(ctx.http())
      .post('/v1/auth/signup')
      .send({ email: 'nomobile@example.com', password: 'Demo12345!', fullName: 'بلا هاتف', organizationName: 'مؤسسة ٢', brandName: 'براند ٢' });
    expect(without.status).toBe(201);
    const [second] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'nomobile@example.com'));
    expect(second.mobile).toBeNull();
  });
});
