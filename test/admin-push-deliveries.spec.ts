import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, login, seedDemo, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp();
  await seedDemo(ctx.db, { reset: true, influencerCount: 2 });
}, 120000);
afterAll(async () => {
  await ctx.close();
});

/**
 * The endpoint exists because a push attempt was invisible from outside the database: this is the
 * surface that makes "it was sent" and "it never ran" different things to look at.
 */
describe('the admin push-delivery read', () => {
  it('lists the attempts with the provider answer, newest first, and filters by status', async () => {
    const [user] = await ctx.db.select().from(schema.users).limit(1);
    const [device] = await ctx.db
      .insert(schema.deviceTokens)
      .values({ userId: user.id, platform: 'ANDROID', token: 'tok-abcdef123456' })
      .returning();
    await ctx.db.insert(schema.pushDeliveries).values({
      userId: user.id,
      deviceId: device.id,
      platform: 'ANDROID',
      status: 'SENT',
      providerMessageId: 'projects/zmarketeer/messages/1',
    });
    await ctx.db.insert(schema.pushDeliveries).values({
      userId: user.id,
      deviceId: device.id,
      platform: 'ANDROID',
      status: 'FAILED',
      errorCode: 'UNREGISTERED',
      errorMessage: 'Requested entity was not found.',
    });
    const admin = await login(ctx, 'admin@zmarketeer.com');

    const all = await request(ctx.http()).get('/v1/admin/push-deliveries').set('Authorization', `Bearer ${admin.accessToken}`);

    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    expect(all.body.items[0]).toMatchObject({ status: 'FAILED', errorCode: 'UNREGISTERED', tokenTail: '123456' });
    expect(all.body.items[1]).toMatchObject({ status: 'SENT', providerMessageId: 'projects/zmarketeer/messages/1' });

    const sent = await request(ctx.http())
      .get('/v1/admin/push-deliveries?status=SENT')
      .set('Authorization', `Bearer ${admin.accessToken}`);
    expect(sent.status).toBe(200);
    expect(sent.body.total).toBe(1);
    expect(sent.body.items[0].status).toBe('SENT');
  }, 60000);

  it('is closed to anyone who is not the platform', async () => {
    const influencer = await login(ctx, (await ctx.db.select().from(schema.users).where(eq(schema.users.role, 'INFLUENCER')).limit(1))[0].email);
    const res = await request(ctx.http()).get('/v1/admin/push-deliveries').set('Authorization', `Bearer ${influencer.accessToken}`);
    expect(res.status).toBe(403);
  }, 60000);
});
