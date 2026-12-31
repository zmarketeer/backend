import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { instantInZone, zonedVisitSlot } from '../src/common/local-day.js';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The windows a campaign offers, which are the brand's choice and not the branch's whole week.
 *
 * Step one of the wizard draws a branch's visit windows as toggles and the brand ticks the ones this campaign
 * uses; those picks are `campaign_branch_slots`. Two things have to hold the line, and they are the two that
 * used to ignore it: the read that offers her times, and the write that accepts one. A campaign that offers
 * 09:00-12:00 must neither show her 16:00-19:00 nor accept a booking inside it, and a campaign that ticked
 * nothing must keep offering the branch's own hours rather than none.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let branchId: string;
let countryCode: string;
let dayOfWeek: number;
let chosenCampaignId: string;
let openCampaignId: string;
let chosenInvitationId: string;
let openInvitationId: string;
let movedCampaignId: string;
let movedInvitationId: string;
let secondBranchId: string;
let movedDayOfWeek: number;

const brand = () => headers(seed.ownerToken, seed.brandId);
const her = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

async function createCampaign(name: string, branchSlots?: { branchId: string; weekday: number; startsAt: string; endsAt: string }[]) {
  const res = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({
      name,
      brief: 'Visit the branch and post a story',
      startsOn: dayFrom(1),
      endsOn: dayFrom(20),
      landingUrl: 'https://example.com/windows',
      branchIds: [branchId],
      deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }],
      ...(branchSlots ? { branchSlots } : {}),
    });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  // A booking is refused on a campaign that is not live, and that rule is not what this file is about.
  await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, res.body.id));
  return res.body.id as string;
}

async function invite(campaignId: string) {
  const [row] = await ctx.db
    .insert(schema.invitations)
    .values({
      campaignId,
      influencerId: seed.influencerProfileId,
      branchId,
      status: 'COMPLETED',
      executionStatus: 'NOT_BOOKED',
    })
    .returning({ id: schema.invitations.id });
  return row.id;
}

const at = (hour: number) => instantInZone({ countryCode, daysFromNow: 3, hour }).toISOString();

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  branchId = seed.branchIds[0];
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, branchId));
  countryCode = branch.countryCode as string;

  // The day the bookings below land on decides which weekday's windows matter.
  const slot = zonedVisitSlot(countryCode, new Date(at(10)));
  dayOfWeek = slot.dayOfWeek;

  // The seed books visits on this branch; a window edit that orphans one is refused, and that rule is not
  // what this file is about.
  await ctx.db.update(schema.invitations).set({ visitAt: null }).where(eq(schema.invitations.branchId, branchId));

  // Two windows on that weekday, both open, so "narrowed" and "not narrowed" are different answers.
  const put = await request(ctx.http())
    .put(`/v1/brand/branches/${branchId}/visit-windows`)
    .set(brand())
    .send([
      { dayOfWeek, startsAt: '09:00', endsAt: '12:00', maxVisitors: 2 },
      { dayOfWeek, startsAt: '16:00', endsAt: '19:00', maxVisitors: 2 },
    ]);
  expect(put.status, JSON.stringify(put.body).slice(0, 300)).toBe(200);

  chosenCampaignId = await createCampaign('Morning only', [
    { branchId, weekday: dayOfWeek, startsAt: '09:00', endsAt: '12:00' },
  ]);
  openCampaignId = await createCampaign('No windows ticked');

  chosenInvitationId = await invite(chosenCampaignId);
  openInvitationId = await invite(openCampaignId);

  // A second branch, for the case where the branch moves its hours out from under a campaign's chosen window.
  secondBranchId = seed.branchIds[1];
  const [secondBranch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, secondBranchId));
  const secondCountry = secondBranch.countryCode as string;
  movedDayOfWeek = zonedVisitSlot(secondCountry, new Date(instantInZone({ countryCode: secondCountry, daysFromNow: 3, hour: 10 }))).dayOfWeek;
  await ctx.db.update(schema.invitations).set({ visitAt: null }).where(eq(schema.invitations.branchId, secondBranchId));
  const putSecond = await request(ctx.http())
    .put(`/v1/brand/branches/${secondBranchId}/visit-windows`)
    .set(brand())
    .send([{ dayOfWeek: movedDayOfWeek, startsAt: '09:00', endsAt: '12:00', maxVisitors: 2 }]);
  expect(putSecond.status, JSON.stringify(putSecond.body).slice(0, 300)).toBe(200);

  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({
      name: 'Moved hours',
      brief: 'A campaign whose chosen window the branch later moves',
      startsOn: dayFrom(1),
      endsOn: dayFrom(20),
      landingUrl: 'https://example.com/moved',
      branchIds: [secondBranchId],
      branchSlots: [{ branchId: secondBranchId, weekday: movedDayOfWeek, startsAt: '09:00', endsAt: '12:00' }],
      deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }],
    });
  expect(created.status, JSON.stringify(created.body).slice(0, 300)).toBe(201);
  movedCampaignId = created.body.id as string;
  await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, movedCampaignId));
  const [movedInvitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId: movedCampaignId, influencerId: seed.influencerProfileId, branchId: secondBranchId, status: 'COMPLETED', executionStatus: 'NOT_BOOKED' })
    .returning({ id: schema.invitations.id });
  movedInvitationId = movedInvitation.id;

  // The branch moves its hours: the window the campaign chose is gone.
  const moved = await request(ctx.http())
    .put(`/v1/brand/branches/${secondBranchId}/visit-windows`)
    .set(brand())
    .send([{ dayOfWeek: movedDayOfWeek, startsAt: '16:00', endsAt: '19:00', maxVisitors: 2 }]);
  expect(moved.status, JSON.stringify(moved.body).slice(0, 300)).toBe(200);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('a campaign offers only the windows the brand chose', () => {
  it('offers her the chosen window and not the branch\u2019s other one', async () => {
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${chosenInvitationId}`).set(her());
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const offered = (res.body.visitAvailability as { startsAt: string; endsAt: string }[]) ?? [];
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.every((row) => row.startsAt === '09:00' && row.endsAt === '12:00')).toBe(true);
  });

  it('still offers the branch\u2019s own hours when the campaign ticked nothing', async () => {
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${openInvitationId}`).set(her());
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const offered = (res.body.visitAvailability as { startsAt: string; endsAt: string }[]) ?? [];
    const starts = new Set(offered.map((row) => row.startsAt));
    expect(starts.has('09:00')).toBe(true);
    expect(starts.has('16:00')).toBe(true);
  });

  it('refuses a booking inside a window the campaign did not choose', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${chosenInvitationId}/book-visit`)
      .set(her())
      .send({ visitAt: at(17) });
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(409);
  });

  it('accepts a booking inside the chosen window', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${chosenInvitationId}/book-visit`)
      .set(her())
      .send({ visitAt: at(10) });
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  });
});

describe('a branch that moves its hours out from under a chosen window', () => {
  it('tells the brand, on the campaign, which chosen windows no longer exist', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${movedCampaignId}`).set(brand());
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const missing = (res.body.branchSlotsMissing as { branchId: string; startsAt: string; endsAt: string }[]) ?? [];
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ branchId: secondBranchId, startsAt: '09:00:00', endsAt: '12:00:00' });
  });

  it('offers her nothing rather than the branch\u2019s current hours', async () => {
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${movedInvitationId}`).set(her());
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    expect(res.body.visitAvailability).toEqual([]);
  });

  it('refuses the booking with a sentence that names the campaign, not the branch', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${movedInvitationId}/book-visit`)
      .set(her())
      .send({ visitAt: at(10) });
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(409);
    expect(String(res.body.message)).toContain('Moved hours');
  });
});
