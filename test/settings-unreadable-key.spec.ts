import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { DEFAULT_SETTINGS } from '../src/modules/platform/settings.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * One stored key the schema no longer takes must not take the screen with it.
 *
 * This is the outage of 15:38 reproduced: production held `{"defaultSort":"CREDIBILITY"}` after the
 * enum moved on, `SettingsService.all()` parsed every row, and one failure rejected the whole
 * response. An operator lost every settings card because of one word in one key. The contract now is
 * that the unreadable key is named, the schema default stands in for it, and the rest is served.
 */
let ctx: TestCtx;
let adminToken: string;

const breakDiscovery = () =>
  ctx.db
    .update(schema.platformSettings)
    .set({ value: { pageSize: 20, defaultSort: 'CREDIBILITY' } as never })
    .where(eq(schema.platformSettings.key, 'discovery'));

const settings = () => request(ctx.http()).get('/v1/admin/settings').set('Authorization', `Bearer ${adminToken}`);

beforeAll(async () => {
  ctx = await createTestApp();
  ({ adminToken } = await seededContext(ctx));
}, 180000);
afterAll(async () => {
  await ctx.close();
});

describe('a setting the schema rejects', () => {
  it('serves every other key, names the broken one, and stands its default in', async () => {
    await breakDiscovery();
    const res = await settings();
    expect(res.status).toBe(200);
    expect(res.body.unreadable).toEqual([{ key: 'discovery', message: expect.any(String) }]);
    expect(res.body.discovery).toEqual(DEFAULT_SETTINGS.discovery);
    expect(res.body.tiers, 'the other keys are still the stored ones').toEqual(expect.any(Array));
    expect(res.body.billing).toEqual(expect.objectContaining({ feeRateBp: expect.anything() }));
  });

  it('reports nothing unreadable when every key parses', async () => {
    await ctx.db
      .update(schema.platformSettings)
      .set({ value: { pageSize: 20, defaultSort: 'RECOMMENDED' } as never })
      .where(eq(schema.platformSettings.key, 'discovery'));
    const res = await settings();
    expect(res.status).toBe(200);
    expect(res.body.unreadable).toEqual([]);
    expect(res.body.discovery).toEqual({ pageSize: 20, defaultSort: 'RECOMMENDED' });
  });
});
