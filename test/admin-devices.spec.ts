import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The admin read that answers "does this account have anywhere to send a push to".
 *
 * A notification that never arrived and a notification that was never sent used to look identical from outside
 * the container, and the only trace was a log line. This is the first half of that question, answered directly.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);
afterAll(async () => {
  await ctx.close();
});

const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const asBrand = () => ({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': seed.brandId });

describe('the admin device read', () => {
  it('lists the devices an account registered, and says nothing else', async () => {
    // The seeded influencer's own account: the one the app signs in as.
    const [me] = await ctx.db
      .select({ userId: schema.influencers.userId })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const user = { id: me.userId as string };
    await ctx.db.insert(schema.deviceTokens).values({
      userId: user.id,
      token: `apns-${Math.random().toString(36).slice(2)}`,
      platform: 'IOS',
    });

    const res = await request(ctx.http()).get(`/v1/admin/users/${user.id}/devices`).set(asAdmin()).expect(200);
    expect(res.body.userId).toBe(user.id);
    expect(res.body.devices.length).toBeGreaterThan(0);
    expect(res.body.devices[0]).toMatchObject({ platform: 'IOS' });
    expect(res.body.devices[0]).toHaveProperty('registeredAt');
    // The token value is not the operator's business: a device existing is the answer.
    expect(JSON.stringify(res.body)).not.toContain('apns-');
    expect(res.body.note).toBeNull();
  });

  it('says in words when the account has no device, rather than answering with an empty array', async () => {
    const [user] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
    const res = await request(ctx.http()).get(`/v1/admin/users/${user.id}/devices`).set(asAdmin()).expect(200);
    expect(res.body.devices).toEqual([]);
    expect(res.body.note).toContain('لا يوجد جهاز');
  });

  it('refuses an account that does not exist, and refuses anyone who is not an admin', async () => {
    await request(ctx.http()).get('/v1/admin/users/00000000-0000-4000-8000-000000000000/devices').set(asAdmin()).expect(404);
    await request(ctx.http()).get(`/v1/admin/users/${seed.influencerProfileId}/devices`).set(asBrand()).expect(403);
  });
});
