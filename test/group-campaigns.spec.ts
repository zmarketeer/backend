import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * What a saved group has actually been part of.
 *
 * The group's second tab draws the campaigns it has joined, the ones running now, and the history behind
 * them. The definition is the whole point of these tests: a campaign belongs to the group when at least
 * one of the group's current members was invited to it, and "running" is ACTIVE and nothing else. A
 * paused campaign counted as running would tell a brand its group is at work when nobody is being
 * invited anywhere.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

let groupId: string;
let memberIds: string[] = [];
let outsiderId: string;

async function campaign(name: string, status: string, startsOn: string) {
  const [row] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name, status: status as any, startsOn, endsOn: startsOn, currency: 'EGP' })
    .returning();
  return row;
}

async function invite(campaignId: string, influencerIds: string[]) {
  if (!influencerIds.length) return;
  await ctx.db.insert(schema.invitations).values(influencerIds.map((influencerId) => ({ campaignId, influencerId })));
}

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  const visible = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(eq(schema.influencers.isVisible, true))
    .limit(3);
  memberIds = visible.slice(0, 2).map((row) => row.id);
  outsiderId = visible[2].id;
  const created = await request(ctx.http())
    .post('/v1/brand/influencer-groups')
    .set(h())
    .send({ name: 'مجموعة الكافيهات', influencerIds: memberIds });
  expect(created.status).toBe(201);
  groupId = created.body.id;
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the campaigns a group has been part of', () => {
  // The seed already invites its demo influencers to campaigns, and a group is made of those same people,
  // so every count here is read as a difference from the baseline rather than as an absolute.
  let base: { joined: number; running: number; total: number };

  it('counts a campaign once when several members were invited to it, and ignores an outsider', async () => {
    const before = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}`).set(h());
    const beforeHistory = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}/campaigns?pageSize=100`).set(h());
    base = { joined: before.body.campaignsJoined, running: before.body.campaignsRunning, total: beforeHistory.body.total };

    const running = await campaign('حملة جارية', 'ACTIVE', '2026-12-20');
    await invite(running.id, [memberIds[0], memberIds[1], outsiderId]);

    const detail = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}`).set(h());
    expect(detail.status).toBe(200);
    // One campaign, not three invitations: the count is campaigns, and the outsider was not in the group.
    expect(detail.body.campaignsJoined).toBe(base.joined + 1);
    expect(detail.body.campaignsRunning).toBe(base.running + 1);

    const history = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}/campaigns?pageSize=100`).set(h());
    expect(history.status).toBe(200);
    expect(history.body.total).toBe(base.total + 1);
    expect(history.body.campaigns.find((row: any) => row.campaignId === running.id)).toMatchObject({
      name: 'حملة جارية',
      status: 'ACTIVE',
      invited: 2,
    });
  });

  it('counts a paused campaign as joined but not as running, and orders the history newest first', async () => {
    const paused = await campaign('حملة متوقفة', 'PAUSED', '2026-12-24');
    const older = await campaign('حملة قديمة', 'COMPLETED', '2026-11-01');
    await invite(paused.id, [memberIds[0]]);
    await invite(older.id, [memberIds[1]]);

    const detail = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}`).set(h());
    expect(detail.body.campaignsJoined).toBe(base.joined + 3);
    // ACTIVE is the only thing that counts as running: paused is not at work, completed is over.
    expect(detail.body.campaignsRunning).toBe(base.running + 1);

    const history = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}/campaigns?pageSize=100`).set(h());
    expect(history.body.total).toBe(base.total + 3);
    const mine = history.body.campaigns.filter((row: any) => ['حملة متوقفة', 'حملة جارية', 'حملة قديمة'].includes(row.name));
    expect(mine.map((row: any) => row.name)).toEqual(['حملة متوقفة', 'حملة جارية', 'حملة قديمة']);
  });

  it('answers zero for a group nobody has invited yet, rather than leaving the fields out', async () => {
    const fresh = await request(ctx.http())
      .post('/v1/brand/influencer-groups')
      .set(h())
      .send({ name: 'مجموعة جديدة' });
    expect(fresh.status).toBe(201);
    const detail = await request(ctx.http()).get(`/v1/brand/influencer-groups/${fresh.body.id}`).set(h());
    // A zero is a reading: an empty group has been part of nothing, which is different from a field a
    // screen has to guess about.
    expect(detail.body.campaignsJoined).toBe(0);
    expect(detail.body.campaignsRunning).toBe(0);
    const history = await request(ctx.http()).get(`/v1/brand/influencer-groups/${fresh.body.id}/campaigns`).set(h());
    expect(history.body.campaigns).toEqual([]);
    expect(history.body.total).toBe(0);
  });

  it('carries the same two figures on the list route, so a page of groups is one request', async () => {
    // The portal was asking the detail route once per group (`?pageSize=1`) to draw the frame's two chips.
    // The list now answers both, and the numbers are the detail route's own - read from one definition, so a
    // chip cannot contradict the tab behind it.
    const list = await request(ctx.http()).get('/v1/brand/influencer-groups?pageSize=100').set(h());
    expect(list.status).toBe(200);
    const row = list.body.groups.find((group: any) => group.id === groupId);
    expect(row).toBeTruthy();
    const detail = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}`).set(h());
    expect(row.campaignsJoined).toBe(detail.body.campaignsJoined);
    expect(row.campaignsRunning).toBe(detail.body.campaignsRunning);

    // And a group with nothing behind it says zero rather than leaving the field to a screen's guess.
    const empty = list.body.groups.find((group: any) => group.name === 'مجموعة جديدة');
    expect(empty).toBeTruthy();
    expect(empty.campaignsJoined).toBe(0);
    expect(empty.campaignsRunning).toBe(0);
  });

  it('counts a member\'s participations from the states that mean she agreed', async () => {
    // «مشاركات المجموعة» is not the number of invitations: a person invited to ten who declined eight did not take
    // part in ten, and the history tab already carries `invited` for that other question.
    const read = async () => {
      const res = await request(ctx.http()).get(`/v1/brand/influencer-groups/${groupId}?pageSize=100`).set(h());
      expect(res.status).toBe(200);
      return res.body.members;
    };
    const before = await read();
    const baseFirst = before.find((member: any) => member.influencerId === memberIds[0]).campaignsParticipated;
    const baseSecond = before.find((member: any) => member.influencerId === memberIds[1]).campaignsParticipated;

    const accepted = await campaign('حملة مقبولة', 'ACTIVE', '2026-12-25');
    const done = await campaign('حملة منتهية', 'COMPLETED', '2026-12-01');
    const refused = await campaign('حملة مرفوضة', 'ACTIVE', '2026-12-26');
    await ctx.db.insert(schema.invitations).values([
      { campaignId: accepted.id, influencerId: memberIds[0], status: 'ACCEPTED' as any },
      { campaignId: done.id, influencerId: memberIds[0], status: 'COMPLETED' as any },
      { campaignId: refused.id, influencerId: memberIds[0], status: 'DECLINED' as any },
    ]);
    // A pending invitation is not a participation either: nobody has agreed to anything yet.
    const pending = await campaign('حملة معلقة', 'ACTIVE', '2026-12-27');
    await ctx.db.insert(schema.invitations).values({ campaignId: pending.id, influencerId: memberIds[1], status: 'PENDING' as any });

    const after = await read();
    // Two of the three new invitations count: accepted and completed. The declined one does not.
    expect(after.find((member: any) => member.influencerId === memberIds[0]).campaignsParticipated).toBe(baseFirst + 2);
    // And a pending invitation moves nothing: she has not agreed.
    expect(after.find((member: any) => member.influencerId === memberIds[1]).campaignsParticipated).toBe(baseSecond);
  });

  it('keeps another brand’s group out of reach', async () => {
    const res = await request(ctx.http())
      .get('/v1/brand/influencer-groups/00000000-0000-4000-8000-000000000000/campaigns')
      .set(h());
    expect(res.status).toBe(404);
  });
});
