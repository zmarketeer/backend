import request from 'supertest';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The KPI row above the saved-groups list.
 *
 * Two aggregates the screen cannot compute for itself: the rows it holds are one page, and the people in
 * them are memberships rather than people. Both figures use the definitions the per-group numbers already
 * use, so the header and the rows cannot disagree about the same data.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);
const otherBrand = () => headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);

let first: string;
let second: string;
let outsider: string;

async function createGroup(name: string, influencerIds: string[], as = h()) {
  const created = await request(ctx.http()).post('/v1/brand/influencer-groups').set(as).send({ name, influencerIds });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

async function summary(as = h()) {
  const list = await request(ctx.http()).get('/v1/brand/influencer-groups').set(as);
  expect(list.status).toBe(200);
  return list.body.summary as { influencersInGroups: number; influencersTotal: number; campaignsRunning: number };
}

async function campaign(name: string, status: string) {
  const [row] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name, status: status as any, startsOn: '2026-12-20', endsOn: '2026-12-31', currency: 'EGP' })
    .returning();
  return row;
}

async function invite(campaignId: string, influencerIds: string[]) {
  await ctx.db.insert(schema.invitations).values(influencerIds.map((influencerId) => ({ campaignId, influencerId })));
}

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  const visible = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(and(eq(schema.influencers.isVisible, true), eq(schema.influencers.approvalStatus, 'APPROVED')))
    .limit(3);
  [first, second, outsider] = visible.map((row) => row.id);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the figures above the groups list', () => {
  it('counts a person once however many groups hold her, out of the whole directory', async () => {
    const before = await summary();
    // No group yet in a fresh database, so the baseline is zero - asserted rather than assumed, because a
    // baseline that is quietly not zero would make every number below meaningless.
    expect(before.influencersInGroups).toBe(0);

    await createGroup('أولى', [first]);
    await createGroup('تانية', [first, second]);

    const [directory] = await ctx.db.select().from(schema.influencers);
    const after = await summary();
    // Two people, not three memberships: she is saved twice and counted once.
    expect(after.influencersInGroups).toBe(2);
    expect(after.influencersTotal).toBeGreaterThan(0);
    const counted = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers);
    expect(after.influencersTotal).toBe(counted.length);
    expect(directory).toBeTruthy();
  });

  it('counts only this brand\'s groups, not another brand\'s people', async () => {
    const before = await summary();
    // The same influencer saved into a different brand's group is not this brand's classification.
    await createGroup('مجموعة تانية', [outsider, first], otherBrand());
    const after = await summary();
    expect(after.influencersInGroups).toBe(before.influencersInGroups);
  });

  it('counts a running campaign once across every group, ACTIVE only, and only through a member', async () => {
    const before = await summary();

    // One campaign both groups reach, because both hold a member who was invited: one campaign, not two.
    const running = await campaign('حملة جارية', 'ACTIVE');
    await invite(running.id, [first]);
    const once = await summary();
    expect(once.campaignsRunning).toBe(before.campaignsRunning + 1);

    // A paused campaign is not running: nobody is being invited anywhere.
    const paused = await campaign('حملة موقوفة', 'PAUSED');
    await invite(paused.id, [first]);
    expect((await summary()).campaignsRunning).toBe(once.campaignsRunning);

    // An active campaign that only reached somebody outside every group is not the groups' campaign.
    const outside = await campaign('حملة بره المجموعات', 'ACTIVE');
    await invite(outside.id, [outsider]);
    expect((await summary()).campaignsRunning).toBe(once.campaignsRunning);
  });

  it('agrees with an independent count of the same people and campaigns', async () => {
    const list = await request(ctx.http()).get('/v1/brand/influencer-groups').set(h());
    expect(list.status).toBe(200);
    const groupIds = list.body.groups.map((group: any) => group.id);
    expect(groupIds.length).toBeGreaterThan(0);

    // Counted here a different way - group ids in a list, then distinct people and distinct ACTIVE
    // campaigns - so the figure on the screen is checked against the data rather than against itself.
    const members = await ctx.db
      .select({ influencerId: schema.influencerGroupMembers.influencerId })
      .from(schema.influencerGroupMembers)
      .where(inArray(schema.influencerGroupMembers.groupId, groupIds));
    const people = new Set(members.map((row) => row.influencerId).filter((id): id is string => Boolean(id)));
    const running = await ctx.db
      .selectDistinct({ campaignId: schema.invitations.campaignId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(inArray(schema.invitations.influencerId, [...people]), eq(schema.campaigns.status, 'ACTIVE')));

    expect(list.body.summary.influencersInGroups).toBe(people.size);
    expect(list.body.summary.campaignsRunning).toBe(running.length);
  });
});
