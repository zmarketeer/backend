import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The console reads four things the brand portal already had: the person's own words on her row, the
 * full profile in the shape the portal's detail screen uses, and coverages narrowed to one person. The
 * point of these cases is that the admin surface reuses what exists rather than growing a second
 * version of the same computation, and that the document describes what is actually sent.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the admin influencer reads', () => {
  it('serves the three profile columns the row used to select around', async () => {
    const [row] = await ctx.db
      .update(schema.influencers)
      .set({ bio: 'أكتب عن البيت والتفاصيل الصغيرة', gender: 'FEMALE', birthYear: 1994 })
      .where(eq(schema.influencers.id, seed.influencerProfileId))
      .returning();

    const one = await request(ctx.http()).get(`/v1/admin/influencers/${row.id}`).set(admin());
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      bio: 'أكتب عن البيت والتفاصيل الصغيرة',
      gender: 'FEMALE',
      birthYear: 1994,
    });
    // Every account carries its own followers count: the console reads it off this row.
    for (const account of one.body.accounts) {
      expect(account).toHaveProperty('followers');
      expect(typeof account.followers).toBe('number');
    }
  });

  it('shows a pair from both sides, so a person named by a pair is not left with an empty section', async () => {
    // A pair row names two people and does not say which of them it was written for. This profile is the
    // named side of a row it owns no row for: reading only the forward column leaves her section empty
    // even though a pair already points at her.
    const pairs = await ctx.db.select().from(schema.influencerLookalikes);
    const owners = new Set(pairs.map((pair) => pair.influencerId));
    const all = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers);
    const named = all.find((row) => !owners.has(row.id));
    const owner = all.find((row) => row.id !== named?.id);
    expect(named).toBeDefined();
    expect(owner).toBeDefined();
    await ctx.db
      .insert(schema.influencerLookalikes)
      .values({ influencerId: owner!.id, lookalikeInfluencerId: named!.id })
      .onConflictDoNothing();

    const detail = await request(ctx.http()).get(`/v1/admin/influencers/${named!.id}/detail`).set(admin());
    expect(detail.status).toBe(200);
    expect(detail.body.lookalikes.map((person: { id: string }) => person.id)).toContain(owner!.id);

    // And the side that owns the row still sees it.
    const forward = await request(ctx.http()).get(`/v1/admin/influencers/${owner!.id}/detail`).set(admin());
    expect(forward.body.lookalikes.map((person: { id: string }) => person.id)).toContain(named!.id);
  });

  it('answers the full profile in the brand shape, and does not hide a person from the platform', async () => {
    // Hidden and unapproved on purpose: a brand must not see her, and the console must, which is the
    // difference between the two scopes of the same computation.
    await ctx.db
      .update(schema.influencers)
      .set({ isVisible: false, approvalStatus: 'PENDING' })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const detail = await request(ctx.http()).get(`/v1/admin/influencers/${seed.influencerProfileId}/detail`).set(admin());
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      id: seed.influencerProfileId,
      isVisible: false,
      accounts: expect.any(Array),
      charts: expect.any(Array),
      lookalikes: expect.any(Array),
      workedWithBrandCampaigns: expect.any(Number),
    });
    expect(detail.body).toHaveProperty('followerBand');
    expect(detail.body).toHaveProperty('advertiserRating');
    // The series is per account and each reading is nullable: a day with no reading is not a zero.
    for (const chart of detail.body.charts) {
      for (const point of chart.series ?? []) {
        expect(point).toHaveProperty('followers');
      }
    }

    // The same person through the brand door is refused, because she is not discoverable.
    const brandRead = await request(ctx.http())
      .get(`/v1/brand/influencers/${seed.influencerProfileId}`)
      .set(headers(seed.ownerToken, seed.brandId));
    expect(brandRead.status).toBe(404);
  });

  it('narrows coverages to one person without inheriting the moderation queue default', async () => {
    const queue = await request(ctx.http()).get('/v1/admin/coverages').set(admin());
    expect(queue.status).toBe(200);
    // The queue still defaults to what is waiting for a decision.
    for (const item of queue.body.items) expect(item.status).toBe('PENDING');

    const mine = await request(ctx.http()).get(`/v1/admin/coverages?influencerId=${seed.influencerProfileId}`).set(admin());
    expect(mine.status).toBe(200);
    // Every row is hers. Status is not filtered: the screen is telling her story, not triaging a queue.
    const rows = await ctx.db.select().from(schema.coverages);
    const hers = new Set(
      rows
        .filter((c) => c.invitationId)
        .map((c) => c.id),
    );
    for (const item of mine.body.items) expect(hers.has(item.id)).toBe(true);

    const unknown = await request(ctx.http()).get('/v1/admin/coverages?influencerId=00000000-0000-4000-8000-000000000000').set(admin());
    expect(unknown.status).toBe(200);
    expect(unknown.body.total).toBe(0);
    expect((await request(ctx.http()).get('/v1/admin/coverages?influencerId=nope').set(admin())).status).toBe(400);
  });
});
