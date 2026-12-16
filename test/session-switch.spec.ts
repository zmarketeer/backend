import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, login, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let ownerUserId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
  const [owner] = await ctx.db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  ownerUserId = owner.id;
  // A second brand this person runs. Switching is only a question for somebody who has two.
  await ctx.db.insert(schema.brandMembers).values({ userId: ownerUserId, brandId: seed.mixedCurrencyBrandId, role: 'ORG_OWNER' });
});

afterAll(async () => {
  await ctx.close();
});

describe('switching the session into another brand', () => {
  it('mints a token for the chosen brand, and the session stops working in the one it left', async () => {
    // Two brands means no default claim at login: the person chooses, and guessing would put their
    // next request in a brand they did not pick.
    const pair = await login(ctx, 'owner1@zmarketeer.com');

    const switched = await request(ctx.http())
      .post('/v1/brand/session/switch')
      .send({ refreshToken: pair.refreshToken, brandId: seed.mixedCurrencyBrandId });
    expect(switched.status).toBe(200);
    expect(switched.body.accessToken).toBeTruthy();

    // The new token works in the brand it was minted for...
    const inChosen = await request(ctx.http())
      .get('/v1/brand/campaigns')
      .set(headers(switched.body.accessToken, seed.mixedCurrencyBrandId));
    expect(inChosen.status).toBe(200);

    // ...and a header cannot move it back: the header restates the claim, it does not overrule it. The
    // request is answered in the brand the token was minted for, so what comes back is that brand's
    // branches and none of the ones the session left.
    const inLeft = await request(ctx.http()).get('/v1/brand/branches').set(headers(switched.body.accessToken, seed.brandId));
    expect(inLeft.status).toBe(200);
    const returned = (inLeft.body as { id: string }[]).map((b) => b.id);
    expect(returned.length).toBeGreaterThan(0);
    expect(returned.every((id) => seed.mixedCurrencyBranchIds.includes(id))).toBe(true);
    expect(returned.some((id) => seed.branchIds.includes(id))).toBe(false);

    // The refresh token that carried the old scope is spent. Two live refresh tokens for one person
    // is two sessions, and the one they switched away from would keep working.
    const replay = await request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken: pair.refreshToken });
    expect(replay.status).toBe(401);
  });

  it('refuses a brand the person does not belong to, and says which check refused it', async () => {
    const pair = await login(ctx, 'owner1@zmarketeer.com');
    const warn = vi.spyOn(Logger.prototype, 'warn');
    try {
      const res = await request(ctx.http())
        .post('/v1/brand/session/switch')
        .send({ refreshToken: pair.refreshToken, brandId: '11111111-1111-4111-8111-111111111111' });
      expect(res.status).toBe(403);
      // The refusal is on the record. On 16 Dec a switch failed repeatedly in production and left no
      // trace in the portal, in its action, or in the API, which is why this line exists at warn level
      // on the ordinary path rather than behind a debug flag.
      const lines = warn.mock.calls.filter(([payload]) => (payload as { event?: string } | undefined)?.event === 'SWITCH_REFUSED');
      expect(lines).toHaveLength(1);
      expect(lines[0][0]).toMatchObject({ event: 'SWITCH_REFUSED', reason: 'not-a-member' });
      // What it carries: which check fired and whose session it was. Never the credential.
      const logged = JSON.stringify(lines[0][0]);
      expect(logged).not.toContain(pair.refreshToken);
      expect(logged).not.toContain(pair.accessToken);
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses an influencer session, which has no brand to switch into', async () => {
    const pair = await login(ctx, 'influencer1@example.com');
    const res = await request(ctx.http())
      .post('/v1/brand/session/switch')
      .send({ refreshToken: pair.refreshToken, brandId: seed.brandId });
    expect(res.status).toBe(403);
  });

  it('lets a just-rotated token switch exactly once, and not twice', async () => {
    const pair = await login(ctx, 'owner1@zmarketeer.com');
    // The client refreshes, then switches with the token it was holding. That is the order the portal
    // actually makes these calls in, and answering 401 there refuses a session that is perfectly valid.
    await request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken: pair.refreshToken });
    const first = await request(ctx.http())
      .post('/v1/brand/session/switch')
      .send({ refreshToken: pair.refreshToken, brandId: seed.mixedCurrencyBrandId });
    expect(first.status).toBe(200);
    expect(first.body.accessToken).toBeTruthy();

    // Once. The grace is consumed by the switch, so the same token cannot mint a second session.
    const second = await request(ctx.http())
      .post('/v1/brand/session/switch')
      .send({ refreshToken: pair.refreshToken, brandId: seed.brandId });
    expect(second.status).toBe(401);
  });
});
