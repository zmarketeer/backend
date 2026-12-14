import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, PASSWORD, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { hashPassword } from '../src/common/password.js';

let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const login = async (password: string) => {
  const res = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password });
  expect(res.status).toBe(200);
  return res.body as { accessToken: string; refreshToken: string };
};

const me = (token: string) => request(ctx.http()).get('/v1/auth/me').set({ Authorization: `Bearer ${token}` });
const refresh = (token: string) => request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken: token });

describe('a password change ends the sessions issued before it', () => {
  it('kills the access and refresh tokens of the old password, and signs the changer back in', async () => {
    const before = await login(PASSWORD);
    expect((await me(before.accessToken)).status).toBe(200);

    const changed = await request(ctx.http())
      .patch('/v1/auth/password')
      .set({ Authorization: `Bearer ${before.accessToken}` })
      .send({ currentPassword: PASSWORD, newPassword: 'Rotated-Pass-2026' });
    expect(changed.status).toBe(200);
    const after = changed.body as { accessToken: string; refreshToken: string };

    // The token that was valid a moment ago is not valid now. Without the epoch check this reads 200,
    // which is the whole defect: a stolen token surviving the rotation meant to kill it.
    expect((await me(before.accessToken)).status).toBe(401);
    // The refresh token is revoked by the same write, so it cannot mint a replacement either.
    expect((await refresh(before.refreshToken)).status).toBe(401);

    // The person who changed it keeps a working session, and the new password signs in.
    expect((await me(after.accessToken)).status).toBe(200);
    expect((await refresh(after.refreshToken)).status).toBe(200);
    const relogin = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: 'Rotated-Pass-2026' });
    expect(relogin.status).toBe(200);
  }, 60000);

  it('ends the sessions the same way when the password is set by hand in SQL', async () => {
    // This is how the fourteen seeded accounts were rotated: an UPDATE, no API. A rule that only lived
    // in the service would have left every one of those sessions alive.
    const before = await login('Rotated-Pass-2026');
    const [user] = await ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, 'owner1@zmarketeer.com'));

    await ctx.db
      .update(schema.users)
      .set({ passwordHash: await hashPassword('Set-By-Hand-2026') })
      .where(eq(schema.users.id, user.id));

    expect((await me(before.accessToken)).status).toBe(401);
    expect((await refresh(before.refreshToken)).status).toBe(401);

    const relogin = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: 'Set-By-Hand-2026' });
    expect(relogin.status).toBe(200);
  }, 60000);

  it('retires a refresh token the moment it is used, and lets its twin have the same pair', async () => {
    const pair = await login('Set-By-Hand-2026');
    const first = await refresh(pair.refreshToken);
    expect(first.status).toBe(200);
    // A refresh token is single use, but a page load can fire two requests holding the same one. Inside
    // the thirty-second grace the second is answered with the pair the rotation issued rather than a
    // refusal, because a refusal is what signs a brand out mid-work. Past the window it is refused:
    // refresh-grace.spec.ts holds that line, and the generation before this one is refused outright.
    const twin = await refresh(pair.refreshToken);
    expect(twin.status).toBe(200);
    expect(twin.body.refreshToken).toBe(first.body.refreshToken);
  }, 60000);

  it('refuses a wrong current password and leaves the session alone', async () => {
    const pair = await login('Set-By-Hand-2026');
    const wrong = await request(ctx.http())
      .patch('/v1/auth/password')
      .set({ Authorization: `Bearer ${pair.accessToken}` })
      .send({ currentPassword: 'not-the-password', newPassword: 'Another-Pass-2026' });
    expect(wrong.status).toBe(401);
    // Nothing changed, so the session that made the attempt is still good.
    expect((await me(pair.accessToken)).status).toBe(200);
  }, 60000);

  it('refuses a new password that is the current one, and a short one', async () => {
    const pair = await login('Set-By-Hand-2026');
    const same = await request(ctx.http())
      .patch('/v1/auth/password')
      .set({ Authorization: `Bearer ${pair.accessToken}` })
      .send({ currentPassword: 'Set-By-Hand-2026', newPassword: 'Set-By-Hand-2026' });
    expect(same.status).toBe(400);

    const short = await request(ctx.http())
      .patch('/v1/auth/password')
      .set({ Authorization: `Bearer ${pair.accessToken}` })
      .send({ currentPassword: 'Set-By-Hand-2026', newPassword: 'short' });
    expect(short.status).toBe(400);
  }, 60000);
});
