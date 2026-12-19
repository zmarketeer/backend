import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CMS_PAGES } from '../src/modules/cms/cms-defaults.js';
import { createTestApp, seededContext } from './helpers.js';

describe('CMS role gate', () => {
  it('refuses unauthenticated, brand owner, and influencer callers on /v1/admin/cms/*', async () => {
    const ctx = await createTestApp();
    try {
      const { ownerToken, influencerToken, adminToken } = await seededContext(ctx, 2);

      // Unauthenticated -> 401
      const unauth = await request(ctx.http()).get('/v1/admin/cms/pages');
      expect(unauth.status).toBe(401);

      // Brand owner -> 403
      const ownerGet = await request(ctx.http())
        .get('/v1/admin/cms/pages')
        .set({ Authorization: `Bearer ${ownerToken}` });
      expect(ownerGet.status).toBe(403);

      const ownerPut = await request(ctx.http())
        .put('/v1/admin/cms/pages/home/ar/draft')
        .set({ Authorization: `Bearer ${ownerToken}` })
        .send(DEFAULT_CMS_PAGES.home.ar);
      expect(ownerPut.status).toBe(403);

      // Influencer -> 403
      const infPost = await request(ctx.http())
        .post('/v1/admin/cms/pages/home/ar/publish')
        .set({ Authorization: `Bearer ${influencerToken}` })
        .send({});
      expect(infPost.status).toBe(403);

      // Platform admin -> 200
      const adminGet = await request(ctx.http())
        .get('/v1/admin/cms/pages')
        .set({ Authorization: `Bearer ${adminToken}` });
      expect(adminGet.status).toBe(200);

      // Public site endpoint requires no auth
      const pub = await request(ctx.http()).get('/v1/public/content/site?locale=ar');
      expect(pub.status).toBe(200);
    } finally {
      await ctx.close();
    }
  }, 120_000);
});
