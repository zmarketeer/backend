import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { buildCommit } from '../src/common/build.js';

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

describe('a commit nobody can trace', () => {
  it('says unknown rather than reading the value Coolify records', () => {
    // SOURCE_COMMIT is Coolify's deployment record, and on 2026-12-14 it answered 05113bf, a commit that
    // is not in the repository, from a container built by a hand-triggered deploy whose record named a
    // different commit. A plausible sha that is not a real commit is the same shape as a zero that means
    // "not measured": it reads as evidence and is not. Only the baked BUILD_COMMIT is trusted.
    const previous = { BUILD_COMMIT: process.env.BUILD_COMMIT, SOURCE_COMMIT: process.env.SOURCE_COMMIT };
    try {
      delete process.env.BUILD_COMMIT;
      process.env.SOURCE_COMMIT = '05113bf';
      expect(buildCommit()).toBe('unknown');

      process.env.BUILD_COMMIT = 'c0ffee1234';
      expect(buildCommit()).toBe('c0ffee1234');

      delete process.env.BUILD_COMMIT;
      delete process.env.SOURCE_COMMIT;
      expect(buildCommit()).toBe('unknown');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
