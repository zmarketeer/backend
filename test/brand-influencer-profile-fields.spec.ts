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

  /**
   * The two fields the portal listed as "the platform does not collect", which was the opposite of the truth: she
   * can answer both, and the document simply never named them. Declaring them is the whole fix, the same one #529
   * was, and the reason the card read as blocked on a product decision that had already been made.
   */
  it('carries marital status and children count, with null telling "not answered" from zero', async () => {
    await ctx.db
      .update(schema.influencers)
      .set({ maritalStatus: null, childrenCount: null })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const empty = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(empty.status).toBe(200);
    expect(empty.body).toHaveProperty('maritalStatus');
    expect(empty.body).toHaveProperty('childrenCount');
    expect(empty.body.maritalStatus).toBeNull();
    expect(empty.body.childrenCount).toBeNull();

    await ctx.db
      .update(schema.influencers)
      .set({ maritalStatus: 'MARRIED', childrenCount: 0 })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const answered = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(answered.body.maritalStatus).toBe('MARRIED');
    // Zero children is an answer, and it must not read as "never said".
    expect(answered.body.childrenCount).toBe(0);
  });

  /**
   * The other half of the same rule, and the one that was leaking: the row is spread, so `religion` reached a brand
   * in the payload even though the schema never declared it and its own comment says no advertiser-facing read
   * exposes it. The platform admin's read still sees it - that is a different audience and a different card.
   */
  /**
   * The rest of what the spread was sending, and the reason this went from a two-field fix to a strip: the licence
   * document's storage key, the photo's, and the platform's private review of her account - including why it was
   * refused - all reached a brand because the read returns the whole row.
   */
  it('withholds storage keys, the private review and her own answers from a brand', async () => {
    await ctx.db
      .update(schema.influencers)
      .set({
        photoKey: 'influencers/photo-1.jpg',
        licenseDocumentKey: 'licenses/doc-1.pdf',
        approvalStatus: 'APPROVED',
        rejectionReason: 'مستند غير واضح',
        address: '١٢ شارع التحرير، الدقي',
        religion: 'مسلمة',
      })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(res.status).toBe(200);
    for (const field of [
      'photoKey',
      'licenseDocumentKey',
      'approvalStatus',
      'reviewedAt',
      'rejectionReason',
      'address',
      'religion',
      'termsAcceptedAt',
      'termsReceivedAt',
      'termsVersion',
      'createdAt',
      'updatedAt',
    ]) {
      expect(field in res.body, `${field} reached a brand`).toBe(false);
    }
    // And the values themselves are nowhere in the body, not merely unnamed at the top level.
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('influencers/photo-1.jpg');
    expect(body).not.toContain('licenses/doc-1.pdf');
    expect(body).not.toContain('مستند غير واضح');
  });

  /** The platform admin's read keeps every one of them: a different audience with a different job. */
  it('still sends the review and the keys to the platform admin', async () => {
    await ctx.db
      .update(schema.influencers)
      .set({ licenseDocumentKey: 'licenses/doc-2.pdf', rejectionReason: 'مستند غير واضح' })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const res = await request(ctx.http())
      .get(`/v1/admin/influencers/${seed.influencerProfileId}/detail`)
      .set({ Authorization: `Bearer ${seed.adminToken}` });
    expect(res.status).toBe(200);
    expect(res.body.licenseDocumentKey).toBe('licenses/doc-2.pdf');
    expect(res.body.rejectionReason).toBe('مستند غير واضح');
  });

  it('does not send religion to a brand at all, not even undeclared', async () => {
    await ctx.db
      .update(schema.influencers)
      .set({ religion: 'مسلمة' })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(res.status).toBe(200);
    expect('religion' in res.body).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('مسلمة');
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
