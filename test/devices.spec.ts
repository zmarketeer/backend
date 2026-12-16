import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let influencerToken: string;
let ownerToken: string;
let influencerUserId: string;
let ownerUserId: string;

const ANDROID_TOKEN = 'fcm-token-android-0001:APA91b-example';
const IOS_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

const register = (token: string, body: Record<string, unknown>) =>
  request(ctx.http()).post('/v1/devices').set({ Authorization: `Bearer ${token}` }).send(body);

beforeAll(async () => {
  ctx = await createTestApp();
  const seed = await seededContext(ctx);
  influencerToken = seed.influencerToken;
  ownerToken = seed.ownerToken;
  const users = await ctx.db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users);
  influencerUserId = users.find((u) => u.email === 'influencer1@example.com')!.id;
  ownerUserId = users.find((u) => u.email === 'owner1@zmarketeer.com')!.id;
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('device registration', () => {
  it('refuses an anonymous caller', async () => {
    const res = await request(ctx.http()).post('/v1/devices').send({ token: ANDROID_TOKEN, platform: 'ANDROID' });
    expect(res.status).toBe(401);
  });

  it('registers a phone and keeps one row when the same install registers again', async () => {
    const first = await register(influencerToken, { token: ANDROID_TOKEN, platform: 'ANDROID', appVersion: '0.1.0' });
    expect(first.status).toBe(201);
    expect(first.body.platform).toBe('ANDROID');

    const again = await register(influencerToken, { token: ANDROID_TOKEN, platform: 'ANDROID', appVersion: '0.1.1' });
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);

    const rows = await ctx.db.select().from(schema.deviceTokens).where(eq(schema.deviceTokens.token, ANDROID_TOKEN));
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(influencerUserId);
    expect(rows[0].appVersion).toBe('0.1.1');
    expect(rows[0].revokedAt).toBeNull();
  });

  it('moves a handset to the account that signed in on it', async () => {
    // The same physical device, now signed in as somebody else. One row, addressed to them: the
    // previous account must not be able to reach this lock screen any more.
    const res = await register(ownerToken, { token: ANDROID_TOKEN, platform: 'ANDROID' });
    expect(res.status).toBe(201);

    const rows = await ctx.db.select().from(schema.deviceTokens).where(eq(schema.deviceTokens.token, ANDROID_TOKEN));
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(ownerUserId);
  });

  it('revokes the caller’s own token and nothing else', async () => {
    await register(influencerToken, { token: IOS_TOKEN, platform: 'IOS' });

    // Somebody else cannot revoke it.
    const foreign = await request(ctx.http())
      .post('/v1/devices/unregister')
      .set({ Authorization: `Bearer ${ownerToken}` })
      .send({ token: IOS_TOKEN });
    expect(foreign.status).toBe(201);
    expect(foreign.body.revoked).toBe(false);

    const own = await request(ctx.http())
      .post('/v1/devices/unregister')
      .set({ Authorization: `Bearer ${influencerToken}` })
      .send({ token: IOS_TOKEN });
    expect(own.body.revoked).toBe(true);

    const [row] = await ctx.db.select().from(schema.deviceTokens).where(eq(schema.deviceTokens.token, IOS_TOKEN));
    expect(row.revokedAt).not.toBeNull();

    // Registering again after a sign-out is the same row coming back, not a second one.
    const back = await register(influencerToken, { token: IOS_TOKEN, platform: 'IOS' });
    expect(back.body.id).toBe(row.id);
    const [after] = await ctx.db.select().from(schema.deviceTokens).where(eq(schema.deviceTokens.id, row.id));
    expect(after.revokedAt).toBeNull();
  });

  it('rejects a platform that is not a phone platform, and a token that is not a token', async () => {
    const web = await register(influencerToken, { token: ANDROID_TOKEN, platform: 'WEB' });
    expect(web.status).toBe(400);
    const short = await register(influencerToken, { token: 'abc', platform: 'ANDROID' });
    expect(short.status).toBe(400);
  });
});

describe('web push registration', () => {
  const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/ep-abc123:APA91b-example-endpoint';
  const webRegister = (token: string, body: Record<string, unknown>) =>
    request(ctx.http()).post('/v1/devices/web').set({ Authorization: `Bearer ${token}` }).send(body);
  const keys = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };

  it('registers a browser subscription as a device, with both keys kept', async () => {
    const res = await webRegister(influencerToken, { endpoint: ENDPOINT, keys });
    expect(res.status).toBe(201);
    expect(res.body.platform).toBe('WEB');

    const [row] = await ctx.db.select().from(schema.deviceTokens).where(eq(schema.deviceTokens.token, ENDPOINT));
    expect(row.platform).toBe('WEB');
    expect(row.p256dh).toBe(keys.p256dh);
    expect(row.auth).toBe(keys.auth);
    expect(row.revokedAt).toBeNull();
  });

  it('updates the same row when the browser registers again, keys included', async () => {
    const rotated = { ...keys, auth: 'rotated-auth-value' };
    const res = await webRegister(influencerToken, { endpoint: ENDPOINT, keys: rotated });
    expect(res.status).toBe(201);
    const rows = await ctx.db.select().from(schema.deviceTokens).where(eq(schema.deviceTokens.token, ENDPOINT));
    expect(rows).toHaveLength(1);
    expect(rows[0].auth).toBe('rotated-auth-value');
  });

  it('refuses a body that is not an endpoint with both keys', async () => {
    expect((await webRegister(influencerToken, { endpoint: 'not-a-url', keys })).status).toBe(400);
    expect((await webRegister(influencerToken, { endpoint: ENDPOINT, keys: { p256dh: keys.p256dh } })).status).toBe(400);
    expect((await request(ctx.http()).post('/v1/devices/web').send({ endpoint: ENDPOINT, keys })).status).toBe(401);
  });
});
