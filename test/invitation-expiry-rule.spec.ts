import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { expireInvitations } from '../src/worker/handlers.js';
import { invitationIsClosed } from '../src/modules/campaigns/invitation-window.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';
import { endOfDayOn, startOfDayOn } from '../src/common/local-day.js';

/**
 * An invitation's expiry follows the deadline the brand set, and one rule decides it.
 *
 * The bug (#440): an invitation's `expiresAt` was capped by the campaign's *start day*, so a campaign running
 * from the 19th with a deadline of the 25th produced a row that expired at midnight on the 19th - six days
 * before the date the brand was shown and set. Then two call sites disagreed about which date was the rule: the
 * sweep expired on either clock, the accept path refused on the deadline alone, and the sweep won because it
 * writes.
 *
 * These tests pin the rule at its source and pin that the two call sites agree. The agreement test is the
 * important one: a rule that exists twice is a rule that drifts, so what is asserted is not that each side is
 * right on its own but that they answer the same thing about the same rows.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ({ ctx: ctx } = await createSeededTestApp());
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

const AT = new Date('2026-12-19T10:00:00Z');

/** A pending invitation on a campaign with the given start day and deadline, plus its own expiry. */
async function pendingWith(input: { deadline: string | null; expiresAt: Date | null }) {
  const [row] = await ctx.db
    .select({ id: schema.invitations.id, campaignId: schema.invitations.campaignId })
    .from(schema.invitations)
    .where(eq(schema.invitations.status, 'PENDING'))
    .limit(1);
  if (!row) throw new Error('the seed left no pending invitation');
  await ctx.db.update(schema.campaigns).set({ invitationDeadline: input.deadline }).where(eq(schema.campaigns.id, row.campaignId));
  await ctx.db.update(schema.invitations).set({ expiresAt: input.expiresAt, status: 'PENDING' }).where(eq(schema.invitations.id, row.id));
  return row;
}

const statusOf = async (id: string) =>
  (await ctx.db.select({ status: schema.invitations.status }).from(schema.invitations).where(eq(schema.invitations.id, id)))[0]!.status;

describe('the invitation expiry rule', () => {
  it('gives an invitation the deadline the brand set, not the campaign start day', async () => {
    const [campaign] = await ctx.db
      .select({ id: schema.campaigns.id, brandId: schema.campaigns.brandId })
      .from(schema.campaigns)
      .limit(1);
    const [branch] = await ctx.db
      .select({ id: schema.branches.id, countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, campaign!.brandId))
      .limit(1);
    // An influencer this campaign has not invited yet: an invitation that is already there is skipped, and the
    // row this test reads has to be the one the invite writes.
    const invited = await ctx.db
      .select({ id: schema.invitations.influencerId })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, campaign!.id));
    const taken = new Set(invited.map((row) => row.id));
    // In the campaign's own country: an influencer who does not work there is refused before any row is written.
    const visible = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.isVisible, true), eq(schema.influencers.countryCode, branch!.countryCode)));
    const influencer = visible.find((row) => !taken.has(row.id));
    expect(influencer, 'every visible influencer is already invited to this campaign').toBeDefined();
    // The campaign starts tomorrow and takes answers until a week from tomorrow. The start day must not cap the
    // invitation: that is exactly the bug - a brand shown 25 December whose row died at midnight on the 19th.
    const startsOn = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const deadline = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    await ctx.db
      .update(schema.campaigns)
      .set({ status: 'COLLECTING_RESPONSES', startsOn, endsOn: new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10), invitationDeadline: deadline })
      .where(eq(schema.campaigns.id, campaign!.id));

    const { InvitationsService } = await import('../src/modules/campaigns/invitations.service.js');
    const created = await ctx.app
      .get(InvitationsService)
      .invite({ brandId: campaign!.brandId, role: 'ORG_OWNER', branchIds: [] } as never, campaign!.id, {
        branchId: branch!.id,
        influencerIds: [influencer!.id],
      } as never);

    // The row the invite wrote, read by its own id: the campaign already carries seeded invitations and one of
    // those would answer for a row this test never made.
    const [written] = await ctx.db
      .select({ expiresAt: schema.invitations.expiresAt })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, (created as { invitations: { id: string }[] }).invitations[0]!.id));
    expect(written!.expiresAt?.toISOString()).toBe(endOfDayOn(branch!.countryCode, deadline).toISOString());
    // And it is well past the campaign's start day, which is what used to cap it.
    expect(written!.expiresAt!.getTime()).toBeGreaterThan(startOfDayOn(branch!.countryCode, startsOn).getTime());
  });

  it('refuses a campaign whose start day has passed, and allows one starting today', async () => {
    const { InvitationsService } = await import('../src/modules/campaigns/invitations.service.js');
    const service = ctx.app.get(InvitationsService);
    const { todayInOperatingZone, operatingDayAgo, COUNTRY_TIMEZONE } = await import('../src/common/local-day.js');

    // `daysAgo` rather than a date string, because the date has to be computed in the branch's zone and the branch
    // is only known inside here.
    const setup = async (daysAgo: number) => {
      const [campaign] = await ctx.db.select().from(schema.campaigns).limit(1);
      const [branch] = await ctx.db
        .select({ id: schema.branches.id, countryCode: schema.branches.countryCode })
        .from(schema.branches)
        .where(eq(schema.branches.brandId, campaign!.brandId))
        .limit(1);
      // The guard compares the campaign's start day with the day it is *where the branch is*, so "today" has to be
      // computed in that same zone. Using the default operating zone made this test refuse its own "today" case in
      // the hour when Cairo and a Riyadh branch are already on different dates - the test's clock, not the rule.
      const zone = COUNTRY_TIMEZONE[branch!.countryCode as string];
      expect(zone, `no timezone is configured for branch country ${branch!.countryCode}`).toBeDefined();
      const startsOn = operatingDayAgo(daysAgo, new Date(), zone);
      const invited = await ctx.db
        .select({ id: schema.invitations.influencerId })
        .from(schema.invitations)
        .where(eq(schema.invitations.campaignId, campaign!.id));
      const taken = new Set(invited.map((row) => row.id));
      const visible = await ctx.db
        .select({ id: schema.influencers.id })
        .from(schema.influencers)
        .where(and(eq(schema.influencers.isVisible, true), eq(schema.influencers.countryCode, branch!.countryCode)));
      const influencer = visible.find((row) => !taken.has(row.id));
      expect(influencer, 'every visible influencer is already invited to this campaign').toBeDefined();
      await ctx.db
        .update(schema.campaigns)
        .set({
          status: 'COLLECTING_RESPONSES',
          startsOn,
          endsOn: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
          invitationDeadline: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
        })
        .where(eq(schema.campaigns.id, campaign!.id));
      return () =>
        service.invite({ brandId: campaign!.brandId, role: 'ORG_OWNER', branchIds: [] } as never, campaign!.id, {
          branchId: branch!.id,
          influencerIds: [influencer!.id],
        } as never);
    };

    // Yesterday, in the branch's own zone: the campaign has begun, so an invitation is refused.
    const inviteToStarted = await setup(1);
    await expect(inviteToStarted()).rejects.toMatchObject({ response: { code: 'CAMPAIGN_ALREADY_STARTED' } });

    // Today, in the branch's own zone: the day has begun but the campaign has not passed, so it is allowed.
    // This is the case that used to refuse itself between 22:00Z and midnight, when today's first instant is
    // behind the clock while today's date has not arrived in UTC.
    const inviteToToday = await setup(0);
    await expect(inviteToToday()).resolves.toBeDefined();
  });

  it('agrees with the sweep about every row, which is the whole point of one rule', async () => {
    const cases = [
      // Closed by its own expiry, deadline still open.
      { deadline: '2026-12-31', expiresAt: new Date('2026-12-18T10:00:00Z') },
      // Open by its own expiry, closed by the deadline day.
      { deadline: '2026-12-18', expiresAt: new Date('2026-12-31T10:00:00Z') },
      // Open on both clocks.
      { deadline: '2026-12-31', expiresAt: new Date('2026-12-31T10:00:00Z') },
      // No deadline at all: only its own expiry can close it.
      { deadline: null, expiresAt: new Date('2026-12-31T10:00:00Z') },
    ];
    const rows: { id: string; verdict: boolean }[] = [];
    for (const entry of cases) {
      const row = await pendingWith(entry);
      rows.push({ id: row.id, verdict: invitationIsClosed({ now: AT, expiresAt: entry.expiresAt, invitationDeadline: entry.deadline }).closed });
    }

    await expireInvitations(ctx.db, AT);

    for (const [index, row] of rows.entries()) {
      const swept = (await statusOf(row.id)) === 'EXPIRED';
      expect(swept, `case ${index}: the sweep and the accept path must agree`).toBe(row.verdict);
    }
  });

  it('refuses an answer on an invitation whose own date has passed, even while the campaign still takes answers', async () => {
    const row = await pendingWith({ deadline: '2026-12-31', expiresAt: new Date(Date.now() - 86_400_000) });
    const { InvitationsService } = await import('../src/modules/campaigns/invitations.service.js');
    const service = ctx.app.get(InvitationsService);
    const err = await service.acceptInvitation(row.id).catch((error) => error);
    // It used to be allowed: the accept path read the campaign deadline and nothing else, so a row the sweep
    // would expire could still be answered.
    expect(err).toMatchObject({ response: { code: 'INVITATION_EXPIRED' } });
    expect(await statusOf(row.id)).toBe('PENDING');
  });
});
