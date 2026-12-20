import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * The verification panel's score.
 *
 * The panel draws 86/100 and التقييم العام as the first thing it shows, and there is no agreed formula - nobody
 * has decided what the score measures or how the parts weigh. So the route answers the envelope and leaves the
 * number null: a figure invented here would be authoritative and arbitrary at the same time, which is worse than
 * a blank. What it does carry is every measurement that exists, so the panel can say "no score" and still answer
 * why, which is the question a reviewer actually asks.
 *
 * The components are counts taken from rows - the accounts she has and whether each was checked, the platforms
 * they cover, the audience on the checked ones, and how much of her own profile she filled in - and this file
 * holds them to the rows rather than to themselves.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

/** A pending request for a person of our own, so the components are known exactly. */
async function requestFor(accounts: { platform: string; status: 'VERIFIED' | 'PENDING'; followers: number }[], fill: { bio?: string; city?: string } = {}) {
  const [person] = await ctx.db
    .insert(schema.influencers)
    .values({ displayName: 'مؤثرة للتقييم', countryCode: 'EG', bio: fill.bio ?? null, city: fill.city ?? null, categories: ['BEAUTY'] })
    .returning();
  if (accounts.length) {
    await ctx.db.insert(schema.influencerAccounts).values(
      accounts.map((account, index) => ({
        influencerId: person.id,
        platform: account.platform,
        handle: `rt-score-${index}-${Math.random().toString(36).slice(2, 6)}`,
        status: account.status,
        followers: account.followers,
      })),
    );
  }
  const [row] = await ctx.db.insert(schema.verificationRequests).values({ influencerId: person.id }).returning();
  return row.id as string;
}

const score = (id: string) => request(ctx.http()).get(`/v1/admin/verification-requests/${id}/score`).set(admin());

describe('the verification score envelope', () => {
  it('answers the envelope with a null score, and counts her accounts honestly', async () => {
    const id = await requestFor([
      { platform: 'INSTAGRAM', status: 'VERIFIED', followers: 12_000 },
      { platform: 'TIKTOK', status: 'VERIFIED', followers: 3_000 },
      { platform: 'SNAPCHAT', status: 'PENDING', followers: 999 },
    ]);
    const res = await score(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Null, not zero: "nobody has decided how to weigh this" and "she scored nothing" are different sentences.
    expect(res.body.score).toBeNull();
    expect(res.body.scoredAt).toBeNull();
    expect(res.body.components).toMatchObject({
      accountsTotal: 3,
      accountsVerified: 2,
      accountsUnverified: 1,
      platformsVerified: 2,
      // Only the checked accounts count: an unverified handle is a number nobody has confirmed.
      followersVerified: 15_000,
    });
  });

  it('counts the profile facts a reviewer checks by eye', async () => {
    const filled = await score(await requestFor([], { bio: 'أكتب عن الجمال', city: 'القاهرة' }));
    // Name, country and categories always, plus the bio and the city this case fills: five of five.
    expect(filled.body.components.profileFieldsFilled).toBe(5);
    expect(filled.body.components.profileFieldsTotal).toBe(5);
  });

  it('says so when there is nothing to measure rather than answering a number', async () => {
    const empty = await score(await requestFor([]));
    expect(empty.body.score).toBeNull();
    expect(empty.body.components.accountsTotal).toBe(0);
    expect(empty.body.components.accountsVerified).toBe(0);
    expect(empty.body.components.followersVerified).toBe(0);
  });

  it('refuses a request that is not there', async () => {
    const missing = await score('00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
  });

  it('is a platform read: a brand owner is refused', async () => {
    const id = await requestFor([{ platform: 'INSTAGRAM', status: 'VERIFIED', followers: 100 }]);
    const refused = await request(ctx.http())
      .get(`/v1/admin/verification-requests/${id}/score`)
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});
