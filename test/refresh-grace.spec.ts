import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, login, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The thirty seconds in which a rotation may be replayed.
 *
 * A page load fires several requests together, and when the access token has expired every one of them
 * exchanges the same refresh token. The API revokes the token it was handed, so the first wins and the
 * rest are refused, and a refusal is what ends a session: the brand is signed out mid-work. The client
 * holds one in-flight refresh for its own case; this is the server half, for two replicas or two clients
 * racing the same session.
 *
 * The line these cases draw: one generation back, thirty seconds, and the pair the rotation issued.
 * Anything wider turns rotation into a second permanent key, which is the hole this must not open.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx, 3);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

const refresh = (refreshToken: string) => request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken });

const rowFor = async (refreshToken: string) => {
  const [row] = await ctx.db.select().from(schema.refreshTokens).where(eq(schema.refreshTokens.tokenHash, sha256Of(refreshToken)));
  return row;
};

// The same digest the service uses; imported lazily so the spec reads as the service does.
import { sha256 as sha256Of } from '../src/common/crypto.js';

describe('a rotation replayed', () => {
  it('hands the twin request the pair the rotation issued, not a third one', async () => {
    const session = await login(ctx, 'owner1@zmarketeer.com');

    const first = await refresh(session.refreshToken);
    expect(first.status).toBe(200);
    const second = await refresh(session.refreshToken);
    expect(second.status).toBe(200);

    // The same pair, not a new generation: a third pair would revoke the one the first caller is
    // holding, and that caller's next request would sign them out.
    expect(second.body.refreshToken).toBe(first.body.refreshToken);
    expect(second.body.accessToken).toBe(first.body.accessToken);

    // And the pair they now share still works, which is the whole point.
    const third = await refresh(first.body.refreshToken);
    expect(third.status).toBe(200);
  });

  it('refuses the same token once the thirty seconds have passed', async () => {
    const session = await login(ctx, 'owner1@zmarketeer.com');
    const first = await refresh(session.refreshToken);
    expect(first.status).toBe(200);

    await ctx.db
      .update(schema.refreshTokens)
      .set({ graceUntil: new Date(Date.now() - 1_000) })
      .where(eq(schema.refreshTokens.tokenHash, sha256Of(session.refreshToken)));

    const late = await refresh(session.refreshToken);
    expect(late.status).toBe(401);
    // The refusal is about the spent token only: the live pair is untouched.
    expect((await refresh(first.body.refreshToken)).status).toBe(200);
  });

  it('refuses a token from two generations back even inside the window', async () => {
    const session = await login(ctx, 'owner1@zmarketeer.com');
    const first = await refresh(session.refreshToken);
    const second = await refresh(first.body.refreshToken);
    expect(second.status).toBe(200);

    // session.refreshToken is two generations behind the live pair now. Its own grace was superseded
    // when the token it issued was rotated, so it is reuse, not a race.
    expect((await refresh(session.refreshToken)).status).toBe(401);
  });

  it('does not resurrect a session whose pair has since been revoked', async () => {
    const session = await login(ctx, 'owner1@zmarketeer.com');
    const first = await refresh(session.refreshToken);
    expect(first.status).toBe(200);

    // A password change ends every open session. The grace window is not a way around that.
    await ctx.db
      .update(schema.refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.refreshTokens.tokenHash, sha256Of(first.body.refreshToken))));

    expect((await refresh(session.refreshToken)).status).toBe(401);
  });

  it('keeps the seal shut to anyone without the spent token', async () => {
    const session = await login(ctx, 'owner1@zmarketeer.com');
    const first = await refresh(session.refreshToken);
    const row = await rowFor(session.refreshToken);
    expect(row?.graceCipher).toBeTruthy();

    // The row on its own is not a session: the cipher opens only under the token that was spent, so a
    // copy of the table cannot mint one.
    expect(row?.graceCipher).not.toContain(first.body.refreshToken);
  });
});
