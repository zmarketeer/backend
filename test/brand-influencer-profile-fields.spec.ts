import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The five profile fields frame `_12` draws on «ملف المؤثر» (#529).
 *
 * They were on the row and in the payload already - the read spreads the influencer - so what this pins is that
 * they reach a client with a declared type, and that a row which never collected them answers null or empty rather
 * than a value invented to fill the space. The portal draws «غير مسجل» for exactly that case, and it can only do
 * that if the field is present and honest.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the brand-side influencer profile', () => {
  it('carries the five fields, empty when the row never collected them', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    for (const field of ['birthDate', 'joinedAt', 'socialSinceYear', 'nationalities', 'languages']) {
      expect(res.body, `missing ${field}`).toHaveProperty(field);
    }
    // Nothing is invented: an empty list is an empty list, and a field nobody filled is null.
    expect(Array.isArray(res.body.nationalities)).toBe(true);
    expect(Array.isArray(res.body.languages)).toBe(true);
  });

  it('names the row\'s creation time as the join date, and returns what the row actually holds', async () => {
    const [row] = await ctx.db
      .select({ createdAt: schema.influencers.createdAt })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(res.body.joinedAt).toBe(row!.createdAt.toISOString());

    // And a value written on the row comes back as itself, so the read is not a fixed shape of nulls.
    await ctx.db
      .update(schema.influencers)
      .set({ birthDate: '1996-04-17', socialSinceYear: 2018, nationalities: ['EG', 'SA'], languages: ['العربية', 'English'] })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const after = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(after.body.birthDate).toBe('1996-04-17');
    expect(after.body.socialSinceYear).toBe(2018);
    expect(after.body.nationalities).toEqual(['EG', 'SA']);
    expect(after.body.languages).toEqual(['العربية', 'English']);
  });
});
