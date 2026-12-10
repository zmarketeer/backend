import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * "Is the fix live" has to be answerable from the running process. Coolify reports HEAD, headers in
 * front of the app are Cloudflare's, and a hashed asset path proves only that a build is different.
 */
let ctx: TestCtx;

beforeAll(async () => {
  // Set before the app is built: the value is read once, the way the image bakes it.
  process.env.BUILD_COMMIT = 'c0ffee1234';
  ctx = await createTestApp();
  await seededContext(ctx, 2);
}, 120000);
afterAll(async () => {
  delete process.env.BUILD_COMMIT;
  await ctx?.close();
});

describe('build identity', () => {
  it('answers with the commit the image was built from, on every response', async () => {
    const health = await request(ctx.http()).get('/health');
    expect(health.status).toBe(200);
    expect(health.headers['x-build-commit']).toBe('c0ffee1234');

    // Not only on health: a screen asking "which code answered this" reads any response.
    const other = await request(ctx.http()).post('/v1/auth/login').send({ email: 'nobody@example.com', password: 'x' });
    expect(other.headers['x-build-commit']).toBe('c0ffee1234');
  });
});
