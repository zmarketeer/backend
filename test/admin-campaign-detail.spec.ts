import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The console's campaign detail. It is held undeployed until this answers, and the campaign list's name
 * now opens it, so the two things that matter are that the row is the campaign's own and that a 404 means
 * "no such campaign" rather than "the read failed".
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

describe('the admin campaign detail', () => {
  it('answers the campaign row, its types and its branches', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).limit(1);
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${campaign.id}`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: campaign.id,
      name: campaign.name,
      status: campaign.status,
      currency: campaign.currency,
      types: expect.any(Array),
      branches: expect.any(Array),
      invitationCount: expect.any(Number),
      pendingCoverages: expect.any(Number),
    });
    expect(typeof res.body.brandName).toBe('string');
    expect(typeof res.body.organizationName).toBe('string');
    // The counts are the same ones the list carries, read from the rows rather than stored.
    const invitations = (await ctx.db.select().from(schema.invitations)).filter((row) => row.campaignId === campaign.id);
    expect(res.body.invitationCount).toBe(invitations.length);

    const linked = await ctx.db.select().from(schema.campaignBranches).where(eq(schema.campaignBranches.campaignId, campaign.id));
    expect(res.body.branches.map((branch: { id: string }) => branch.id).sort()).toEqual(linked.map((row) => row.branchId).sort());
  });

  it('answers 404 for a campaign that does not exist, and only for that', async () => {
    const missing = await request(ctx.http())
      .get('/v1/admin/campaigns/00000000-0000-4000-8000-000000000000')
      .set(admin());
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe('Campaign not found');

    // A malformed id is a bad request, not a missing campaign: the screen must not read it as absence.
    const malformed = await request(ctx.http()).get('/v1/admin/campaigns/not-a-uuid').set(admin());
    expect(malformed.status).toBe(400);
  });

  it('is a platform read: a brand owner is refused', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).limit(1);
    const refused = await request(ctx.http())
      .get(`/v1/admin/campaigns/${campaign.id}`)
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});
