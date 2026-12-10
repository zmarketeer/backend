import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The console's suspend switch on an influencer row, and the campaign invitation list beside it.
 *
 * Two things are under test and they are one truth each: the switch writes users.is_active (there is no
 * second flag on the profile), and accepted_at is a record written when the agreement happened, not a
 * date derived from updated_at.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let orphanProfileId: string;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  // A profile with no login account: the row the console cannot draw a switch for.
  const [orphan] = await ctx.db.insert(schema.influencers).values({ displayName: 'ملف بلا حساب' }).returning();
  orphanProfileId = orphan.id;
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the influencer account switch', () => {
  it('reports the account state, and null where the profile has no account', async () => {
    const res = await request(ctx.http()).get('/v1/admin/influencers').query({ pageSize: 100 }).set(admin());
    expect(res.status).toBe(200);
    const mine = res.body.items.find((row: { id: string }) => row.id === seed.influencerProfileId);
    expect(mine.isActive).toBe(true);
    const orphan = res.body.items.find((row: { id: string }) => row.id === orphanProfileId);
    // Not false: there is no account state to report, and false would read as suspended.
    expect(orphan.isActive).toBeNull();

    const one = await request(ctx.http()).get(`/v1/admin/influencers/${seed.influencerProfileId}`).set(admin());
    expect(one.status).toBe(200);
    expect(one.body.isActive).toBe(true);
  });

  it('suspends the account behind the profile by writing users.is_active', async () => {
    const res = await request(ctx.http())
      .patch(`/v1/admin/influencers/${seed.influencerProfileId}`)
      .set(admin())
      .send({ isActive: false });
    expect(res.status).toBe(200);
    expect(res.body.isActive).toBe(false);

    const [profile] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, seed.influencerProfileId));
    const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, profile.userId!));
    expect(user.isActive).toBe(false);

    // The token she already holds stops opening the app: the guard reads the same column.
    // Any route, the guard's own order: an inactive account is refused before the role is read.
    const denied = await request(ctx.http()).get('/v1/admin/staff').set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(denied.status).toBe(401);

    await ctx.db.update(schema.users).set({ isActive: true }).where(eq(schema.users.id, profile.userId!));
    const back = await request(ctx.http()).get(`/v1/admin/influencers/${seed.influencerProfileId}`).set(admin());
    expect(back.body.isActive).toBe(true);
  });

  it('refuses the switch on a profile with no account, in words the console can show', async () => {
    const res = await request(ctx.http())
      .patch(`/v1/admin/influencers/${orphanProfileId}`)
      .set(admin())
      .send({ isActive: false });
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toContain('حساب دخول');
  });
});

describe("a campaign's invitation list", () => {
  it('carries acceptedAt when the agreement happened and null when it did not', async () => {
    // A seeded campaign, cleared of its own invitations first: the pair is unique and the seed has rows.
    const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, seed.brandId));
    await ctx.db.delete(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id));
    const [second] = await ctx.db.insert(schema.influencers).values({ displayName: 'مؤثرة ثانية' }).returning();
    const acceptedAt = new Date('2026-12-10T18:00:00.000Z');
    await ctx.db.insert(schema.invitations).values([
      { campaignId: campaign.id, influencerId: seed.influencerProfileId, status: 'COMPLETED', acceptedAt },
      { campaignId: campaign.id, influencerId: second.id, status: 'PENDING' },
    ]);

    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${campaign.id}/invitations`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    const agreed = res.body.items.find((row: { influencerId: string }) => row.influencerId === seed.influencerProfileId);
    expect(new Date(agreed.acceptedAt).toISOString()).toBe(acceptedAt.toISOString());
    expect(agreed.status).toBe('COMPLETED');
    expect(typeof agreed.influencerName).toBe('string');
    const waiting = res.body.items.find((row: { influencerId: string }) => row.influencerId === second.id);
    // Null is the record saying "no agreement yet", never a date borrowed from another column.
    expect(waiting.acceptedAt).toBeNull();
  });

  it('404s on a campaign that does not exist instead of answering an empty page', async () => {
    const res = await request(ctx.http())
      .get('/v1/admin/campaigns/00000000-0000-4000-8000-000000000000/invitations')
      .set(admin());
    expect(res.status).toBe(404);
  });
});
