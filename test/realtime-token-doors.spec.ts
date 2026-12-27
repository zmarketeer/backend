import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, tokenFor, type TestCtx } from './helpers.js';

/**
 * The socket door has to open for both kinds of viewer.
 *
 * It answered 403 `{"message":"A brand context is required"}` to every brand viewer, because the controller had no
 * brand guard and `viewerOf` reads a brand that only that guard sets. The obvious fix - put the brand guard on it -
 * would have opened the door for brands and shut it for influencers, who have no brand at all, and it would have
 * looked fixed while being worse.
 *
 * So these tests hold both doors at once, and the refusal that is genuine: a caller who is neither an influencer nor
 * a member of any brand still gets a 403.
 *
 * The realtime settings are set here rather than in the shared fixture: `token` and `url` only exist when a
 * deployment has a secret and a server URL, and changing the shared fixture would change what every other suite
 * sees.
 */
process.env.CENTRIFUGO_API_URL = 'http://infra-centrifugo:8000/api';
process.env.CENTRIFUGO_TOKEN_SECRET = 'test-realtime-token-secret-0123456789abcdef';
process.env.CENTRIFUGO_WS_URL = '';

let ctx: TestCtx;
let ownerToken: string;
let influencerToken: string;
let adminToken: string;
let brandId: string;
let influencerUserId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  ownerToken = s.ownerToken;
  influencerToken = s.influencerToken;
  adminToken = s.adminToken;
  brandId = s.brandId;

  const [mine] = await ctx.db
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, s.influencerProfileId));
  influencerUserId = mine.userId!;
}, 60000);

afterAll(async () => {
  await ctx.close();
});

describe('opening the socket as a brand', () => {
  it('answers with a token, a URL on this host and the brand channels', async () => {
    const res = await request(ctx.http())
      .get('/v1/realtime/token')
      .set({ Authorization: `Bearer ${ownerToken}`, 'X-Brand-Id': brandId });

    // The bug this replaces: 403 "A brand context is required".
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.reason).toBeNull();
    expect(res.body.token).toBeTypeOf('string');
    expect(res.body.url).toMatch(/^wss?:\/\/.+\/connection\/websocket$/);
    expect(res.body.channels[0]).toBe(`chat:user:${res.body.channels[0].split('chat:user:')[1]}`);
  });

  it('names the thread channels the brand can actually read', async () => {
    const opened = await request(ctx.http())
      .post('/v1/brand/conversations/with/platform')
      .set({ Authorization: `Bearer ${ownerToken}`, 'X-Brand-Id': brandId })
      .send({});
    expect(opened.status).toBe(201);

    const res = await request(ctx.http())
      .get('/v1/realtime/token')
      .set({ Authorization: `Bearer ${ownerToken}`, 'X-Brand-Id': brandId });
    expect(res.status).toBe(200);
    expect(res.body.channels).toContain(`chat:conv:${opened.body.id}`);
  });
});

describe('opening the socket as an influencer', () => {
  it('answers with a token, a URL and her own channel, with no brand anywhere', async () => {
    const res = await request(ctx.http()).get('/v1/realtime/token').set({ Authorization: `Bearer ${influencerToken}` });

    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.reason).toBeNull();
    expect(res.body.token).toBeTypeOf('string');
    expect(res.body.url).toMatch(/^wss?:\/\/.+\/connection\/websocket$/);
    expect(res.body.channels).toContain(`chat:user:${influencerUserId}`);
  });
});

describe('opening the socket as the platform', () => {
  it('answers for an admin, who belongs to no brand either', async () => {
    const res = await request(ctx.http()).get('/v1/realtime/token').set({ Authorization: `Bearer ${adminToken}` });
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.channels.length).toBeGreaterThan(0);
  });
});

describe('the refusal that is real', () => {
  it('refuses a caller who is neither an influencer nor a member of any brand', async () => {
    const [user] = await ctx.db
      .insert(schema.users)
      .values({
        email: `no-brand-${Date.now()}@example.com`,
        passwordHash: 'x',
        fullName: 'بلا علامة',
        role: 'ORG_OWNER',
      })
      .returning({ id: schema.users.id });
    const token = await tokenFor(ctx, user.id, 'ORG_OWNER');

    const res = await request(ctx.http()).get('/v1/realtime/token').set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(403);
  });

  it('refuses a request with no session at all', async () => {
    const res = await request(ctx.http()).get('/v1/realtime/token');
    expect(res.status).toBe(401);
  });
});
