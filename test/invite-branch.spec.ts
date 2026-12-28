import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { createSeededTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * An invitation carries the branch the influencer is expected to visit. It has to be a branch the
 * campaign targets: pointing it at another branch of the same brand records a visit against a place
 * the campaign never asked for.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 120000);
afterAll(async () => {
  await ctx.close();
});

async function activeCampaign(branchIds: string[], name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, branchIds });
  expect(created.status).toBe(201);
  const activated = await request(ctx.http())
    .post(`/v1/admin/campaigns/${created.body.id}/status`)
    .set(platform())
    .send({ status: 'COLLECTING_RESPONSES' });
  expect(activated.status).toBe(201);
  return created.body.id as string;
}

describe('the branch an invitation points at', () => {
  it('uses the campaign branch when the campaign targets exactly one', async () => {
    const [branchId] = seed.branchIds;
    const campaignId = await activeCampaign([branchId], 'Single branch invite');

    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId] });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(1);
    expect(res.body.invitations[0].branchId).toBe(branchId);
  });

  it('refuses to guess when the campaign targets several branches and none is named', async () => {
    const campaignId = await activeCampaign(seed.branchIds, 'Multi branch invite');
    expect(seed.branchIds.length).toBeGreaterThan(1);

    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('several branches');

    const rows = await ctx.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, campaignId));
    expect(rows).toHaveLength(0);
  });

  it('takes the branch the caller names, when it belongs to the campaign', async () => {
    const campaignId = await activeCampaign(seed.branchIds.slice(0, 2), 'Chosen branch invite');
    const chosen = seed.branchIds[1];

    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: chosen });
    expect(res.status).toBe(201);
    expect(res.body.invitations[0].branchId).toBe(chosen);
  });

  it('refuses a branch the campaign does not target', async () => {
    const campaignId = await activeCampaign([seed.branchIds[0]], 'Narrow campaign invite');
    const outside = seed.branchIds[1];

    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: outside });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('not one of the campaign branches');
  });

  it('refuses an invitation to a campaign with no branches instead of falling back to the brand', async () => {
    const campaignId = await activeCampaign([seed.branchIds[0]], 'Branchless invite');
    // A campaign can end up with no branches only if the link rows go; the point is what the invite
    // does then, so the rows are removed rather than the campaign being built malformed.
    await ctx.db.delete(schema.campaignBranches).where(eq(schema.campaignBranches.campaignId, campaignId));

    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('no branches');

    const rows = await ctx.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.influencerId, seed.influencerProfileId)));
    expect(rows).toHaveLength(0);
  });
});
