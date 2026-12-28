import request from 'supertest';
import { and, desc, eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';
import { tierForBands } from '../src/modules/influencers/tier.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const otherBrand = () => headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const createGroup = (body: Record<string, unknown>) =>
  request(ctx.http()).post('/v1/brand/influencer-groups').set(brand()).send(body);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('saved influencer groups', () => {
  it('saves a group with its members and lists it with a count over the whole group', async () => {
    const created = await createGroup({ name: '  حملة الصيف  ', influencerIds: [seed.influencerProfileId] });
    expect(created.status).toBe(201);
    // Trimmed on the way in, because the name is what a person reads back in the list.
    expect(created.body.name).toBe('حملة الصيف');
    expect(created.body.memberCount).toBe(1);
    expect(created.body.members[0]).toMatchObject({
      influencerId: seed.influencerProfileId,
      availability: 'AVAILABLE',
      unavailableReason: null,
    });

    // The figures the member row draws come from her largest channel, and the specialties from her
    // profile: followers and engagement from one platform, never one from each.
    const [largest] = await ctx.db
      .select()
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.influencerId, seed.influencerProfileId))
      .orderBy(desc(schema.influencerAccounts.followers))
      .limit(1);
    expect(largest).toBeTruthy();
    expect(created.body.members[0]).toMatchObject({
      followers: largest.followers,
      engagementRate: largest.engagementRate,
      avatarUrl: largest.avatarUrl,
      handle: largest.handle,
    });
    const [profile] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, seed.influencerProfileId));
    expect(created.body.members[0].categories).toEqual(profile.categories);

    const list = await request(ctx.http()).get('/v1/brand/influencer-groups').set(brand());
    expect(list.status).toBe(200);
    expect(list.body.groups.some((group: any) => group.id === created.body.id && group.memberCount === 1)).toBe(true);
  });

  it('gives the member the tier the offers table would, and takes it from her verified channels only', async () => {
    const created = await createGroup({ name: 'الفئة', influencerIds: [seed.influencerProfileId] });
    expect(created.status).toBe(201);

    const [bandsRow] = await ctx.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, 'tiers'));
    const bands = (bandsRow!.value as any).tiers ?? bandsRow!.value;
    const accounts = await ctx.db.select().from(schema.influencerAccounts).where(eq(schema.influencerAccounts.influencerId, seed.influencerProfileId));
    const verified = accounts.filter((account) => account.status === 'VERIFIED');
    expect(verified.length).toBeGreaterThan(0);
    // The same rule the campaign's offers table applies (#513): max followers and max engagement across verified
    // channels, so the two screens cannot call the same person two different tiers.
    const expected = tierForBands(bands, {
      followers: Math.max(...verified.map((account) => account.followers)),
      engagementRate: verified.reduce<number | null>(
        (best, account) => (account.engagementRate === null ? best : Math.max(best ?? account.engagementRate, account.engagementRate)),
        null,
      ),
    });
    expect(created.body.members[0].tier).toBe(expected);
    expect(expected).not.toBeNull();

    // A typed handle nobody verified cannot lift her: with no verified channel there is no band to earn.
    await ctx.db.update(schema.influencerAccounts).set({ status: 'PENDING' }).where(eq(schema.influencerAccounts.influencerId, seed.influencerProfileId));
    const after = await request(ctx.http()).get(`/v1/brand/influencer-groups/${created.body.id}`).set(brand());
    expect(after.status).toBe(200);
    expect(after.body.members[0].tier).toBeNull();
  });

  it('refuses a second group with the same name in the same brand, ignoring case and spacing', async () => {
    const first = await createGroup({ name: 'Ramadan' });
    expect(first.status).toBe(201);
    const clash = await createGroup({ name: ' ramadan ' });
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('GROUP_NAME_TAKEN');
  });

  it('answers 404 for another brand\u2019s group, so the id cannot be confirmed', async () => {
    const mine = await createGroup({ name: 'Private to Nile' });
    const peek = await request(ctx.http()).get(`/v1/brand/influencer-groups/${mine.body.id}`).set(otherBrand());
    expect(peek.status).toBe(404);
    const remove = await request(ctx.http()).delete(`/v1/brand/influencer-groups/${mine.body.id}`).set(otherBrand());
    expect(remove.status).toBe(404);
  });

  it('refuses an influencer the brand could not invite, and writes nothing', async () => {
    const group = await createGroup({ name: 'Write-time refusal' });
    expect(group.status).toBe(201);
    // Not approved: a profile the platform has not let through. The group write must refuse it rather
    // than store an id the invite path would later have to reject.
    await ctx.db
      .update(schema.influencers)
      .set({ approvalStatus: 'PENDING' })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const refused = await request(ctx.http())
      .post(`/v1/brand/influencer-groups/${group.body.id}/members`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId] });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('INFLUENCER_NOT_AVAILABLE');
    expect(refused.body.influencerIds).toEqual([seed.influencerProfileId]);
    const after = await request(ctx.http()).get(`/v1/brand/influencer-groups/${group.body.id}`).set(brand());
    expect(after.body.memberCount).toBe(0);
    await ctx.db
      .update(schema.influencers)
      .set({ approvalStatus: 'APPROVED' })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
  });

  it('shows a member who is no longer visible as unavailable, and keeps her in the group', async () => {
    const group = await createGroup({ name: 'Hidden member', influencerIds: [seed.influencerProfileId] });
    await ctx.db.update(schema.influencers).set({ isVisible: false }).where(eq(schema.influencers.id, seed.influencerProfileId));
    const detail = await request(ctx.http()).get(`/v1/brand/influencer-groups/${group.body.id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.memberCount).toBe(1);
    expect(detail.body.members[0]).toMatchObject({ availability: 'UNAVAILABLE', unavailableReason: 'HIDDEN' });
    await ctx.db.update(schema.influencers).set({ isVisible: true }).where(eq(schema.influencers.id, seed.influencerProfileId));
  });

  it('removes a member, and deleting the group leaves invitations already sent untouched', async () => {
    const campaign = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Group campaign', startsOn: dayFrom(10), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(campaign.status).toBe(201);
    await request(ctx.http()).post(`/v1/admin/campaigns/${campaign.body.id}/status`).set(platform()).send({ status: 'COLLECTING_RESPONSES' });
    const sent = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(sent.status).toBe(201);

    const group = await createGroup({ name: 'Shortcut', influencerIds: [seed.influencerProfileId] });
    const removed = await request(ctx.http())
      .post(`/v1/brand/influencer-groups/${group.body.id}/members/remove`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId] });
    expect(removed.status).toBe(200);
    expect(removed.body.removed).toBe(1);
    const gone = await request(ctx.http()).delete(`/v1/brand/influencer-groups/${group.body.id}`).set(brand());
    expect(gone.status).toBe(200);
    expect(gone.body.deleted).toBe(true);

    // The invitation written before the group was deleted is still there: a group is a list, not a
    // record of what happened.
    const invitations = await ctx.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.campaignId, campaign.body.id), eq(schema.invitations.influencerId, seed.influencerProfileId)));
    expect(invitations).toHaveLength(1);
  });

  it('turns a group into invitations on the server, skipping what it cannot send', async () => {
    const campaign = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Group invite', startsOn: dayFrom(10), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    await request(ctx.http()).post(`/v1/admin/campaigns/${campaign.body.id}/status`).set(platform()).send({ status: 'COLLECTING_RESPONSES' });
    const group = await createGroup({ name: 'One press', influencerIds: [seed.influencerProfileId] });

    const first = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.body.id}/invitations`)
      .set(brand())
      .send({ groupId: group.body.id, branchId: seed.branchIds[0] });
    expect(first.status).toBe(201);
    expect(first.body.created).toBe(1);
    expect(first.body.fromGroup).toMatchObject({ id: group.body.id, resolved: 1, invited: 1, skipped: 0 });
    expect(first.body.skippedMembers).toEqual([]);

    // Pressing the same group again sends nothing new and says why, rather than duplicating the invite.
    const again = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.body.id}/invitations`)
      .set(brand())
      .send({ groupId: group.body.id, branchId: seed.branchIds[0] });
    expect(again.status).toBe(201);
    expect(again.body.created).toBe(0);
    expect(again.body.skipped).toBe(1);
    expect(again.body.skippedMembers).toEqual([{ influencerId: seed.influencerProfileId, reason: 'ALREADY_INVITED' }]);
  });

  it('refuses a group that holds nobody it can invite, and names who it skipped', async () => {
    const campaign = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Group nobody', startsOn: dayFrom(10), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    await request(ctx.http()).post(`/v1/admin/campaigns/${campaign.body.id}/status`).set(platform()).send({ status: 'COLLECTING_RESPONSES' });
    const group = await createGroup({ name: 'Nobody available', influencerIds: [seed.influencerProfileId] });
    await ctx.db.update(schema.influencers).set({ approvalStatus: 'PENDING' }).where(eq(schema.influencers.id, seed.influencerProfileId));
    const refused = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.body.id}/invitations`)
      .set(brand())
      .send({ groupId: group.body.id, branchId: seed.branchIds[0] });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('GROUP_HAS_NO_AVAILABLE_MEMBERS');
    expect(refused.body.skippedMembers).toEqual([{ influencerId: seed.influencerProfileId, reason: 'NOT_AVAILABLE' }]);
    await ctx.db.update(schema.influencers).set({ approvalStatus: 'APPROVED' }).where(eq(schema.influencers.id, seed.influencerProfileId));
  });
});
