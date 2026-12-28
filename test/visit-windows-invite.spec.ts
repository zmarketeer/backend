import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';

/**
 * Sending an invitation is the fourth door that has to answer the visit-window question.
 *
 * Publish derives the windows a branch is missing, but a campaign that went live before that
 * derivation existed can still hold an empty calendar, and nothing else would ever fill it: the
 * invitation would then be unbookable, check-in needs a booked visit, and the coverage behind it could
 * never be submitted. These cases pin the two halves of the rule: the branch gets its windows at send
 * time, and a branch that prints open visit hours it cannot turn into a window refuses the invitation
 * with the branch named instead of sending an unbookable one. A branch that makes no visit promise at
 * all still takes the invitation, because sending is not conditional on a slot existing.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const branchId = () => seed.branchIds[0];

async function setHours(rows: { kind: 'OPENING' | 'VISIT'; dayOfWeek: number; isClosed: boolean; opensAt: string | null; closesAt: string | null }[]) {
  await ctx.db.delete(schema.branchWorkingHours).where(eq(schema.branchWorkingHours.branchId, branchId()));
  await ctx.db.insert(schema.branchWorkingHours).values(rows.map((r) => ({ branchId: branchId(), ...r })));
}

const windowsOfBranch = () =>
  ctx.db.select().from(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));

const invitationsOf = (campaignId: string) =>
  ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));

async function anApprovedInfluencer() {
  // The campaign's own country, and ordered by id so the pick cannot move when a row is updated: an
  // invitation to a person in another country is refused by the cross-border gate, which is a different
  // rule from the visit windows this file is about.
  const [branch] = await ctx.db.select({ countryCode: schema.branches.countryCode }).from(schema.branches).where(eq(schema.branches.id, branchId()));
  const rows = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(
      and(
        eq(schema.influencers.approvalStatus, 'APPROVED'),
        eq(schema.influencers.isVisible, true),
        eq(schema.influencers.countryCode, branch.countryCode as string),
      ),
    )
    .orderBy(schema.influencers.id)
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error('the seed has no approved influencer in this branch country to invite');
  // The invitation carries her own posted rate, so she has to have one: an invitation with no amount is
  // refused by name now, and a refusal here would read as the visit-window rule this file is about.
  await ctx.db
    .update(schema.influencers)
    .set({ ratePerCampaignNet: 5_000, rateCurrency: 'EGP', hasRate: true })
    .where(eq(schema.influencers.id, row.id));
  return row.id;
}

/** A live campaign on the branch under test: publish first, then put the branch back in the state under test. */
async function liveCampaign(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const campaignId = created.body.id as string;
  const published = await request(ctx.http()).post(`/v1/admin/campaigns/${campaignId}/status`).set(admin()).send({ status: 'COLLECTING_RESPONSES' });
  expect(published.status).toBe(201);
  return campaignId;
}

// The branch is named explicitly: the campaign may target more than one, and this suite is about the
// branch under test rather than about which branch the API would pick.
const invite = (campaignId: string, influencerIds: string[]) =>
  request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/invitations`).set(brand()).send({ influencerIds, branchId: branchId() });

beforeEach(async () => {
  await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));
}, 60000);

describe('visit windows derived when an invitation is sent', () => {
  it('fills a branch that prints visit hours and has none, so the invitation can be booked', async () => {
    await setHours([
      { kind: 'OPENING', dayOfWeek: 0, isClosed: false, opensAt: '10:00', closesAt: '23:00' },
      { kind: 'VISIT', dayOfWeek: 0, isClosed: false, opensAt: '16:00', closesAt: '19:00' },
      { kind: 'VISIT', dayOfWeek: 2, isClosed: false, opensAt: '16:00', closesAt: '19:00' },
    ]);
    const campaignId = await liveCampaign('حملة دعوة بلا نوافذ');
    // The state a campaign published before this derivation existed is in: hours on the branch, no
    // windows anywhere, so the invitation it sends offers an empty calendar.
    await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));
    expect(await windowsOfBranch()).toHaveLength(0);

    const sent = await invite(campaignId, [await anApprovedInfluencer()]);
    expect(sent.status).toBe(201);
    expect(sent.body.created).toBe(1);

    const derived = sent.body.derivedVisitWindows as { dayOfWeek: number; startsAt: string; maxVisitors: number }[];
    expect(derived).toHaveLength(2);
    expect(derived.map((w) => w.dayOfWeek).sort()).toEqual([0, 2]);
    expect(derived.every((w) => w.maxVisitors === 1)).toBe(true);

    const stored = await windowsOfBranch();
    expect(stored).toHaveLength(2);
    expect(stored.every((w) => w.maxVisitors === 1)).toBe(true);
    expect(await invitationsOf(campaignId)).toHaveLength(1);
  });

  it('refuses the invitation when the branch prints open visit hours it cannot derive, and names the branch', async () => {
    await setHours([{ kind: 'VISIT', dayOfWeek: 0, isClosed: false, opensAt: '16:00', closesAt: '19:00' }]);
    const campaignId = await liveCampaign('حملة دعوة بلا مواعيد زيارة');
    // The hours changed after the campaign went live: an open visit day with no times, and a closed
    // one. Publish cannot derive a single window from this, and neither can an invitation.
    await setHours([
      { kind: 'VISIT', dayOfWeek: 0, isClosed: false, opensAt: null, closesAt: null },
      { kind: 'VISIT', dayOfWeek: 3, isClosed: true, opensAt: null, closesAt: null },
    ]);
    await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));

    const refused = await invite(campaignId, [await anApprovedInfluencer()]);
    expect(refused.status).toBe(409);
    expect(String(refused.body.message)).toContain('الأربعاء');
    // The refusal leaves nothing behind: no invitation to a branch nobody can book, no half-written windows.
    expect(await invitationsOf(campaignId)).toHaveLength(0);
    expect(await windowsOfBranch()).toHaveLength(0);
  });

  it('leaves a capacity the brand set exactly where it was', async () => {
    await setHours([{ kind: 'VISIT', dayOfWeek: 0, isClosed: false, opensAt: '16:00', closesAt: '19:00' }]);
    const campaignId = await liveCampaign('حملة دعوة بسعة مضبوطة');
    await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));
    await ctx.db.insert(schema.visitWindows).values({ branchId: branchId(), dayOfWeek: 0, startsAt: '16:00', endsAt: '19:00', maxVisitors: 6 });

    const sent = await invite(campaignId, [await anApprovedInfluencer()]);
    expect(sent.status).toBe(201);
    expect(sent.body.derivedVisitWindows).toEqual([]);
    const stored = await windowsOfBranch();
    expect(stored).toHaveLength(1);
    expect(stored[0].maxVisitors).toBe(6);
  });

  it('sends the invitation for a branch with no open visit hours, and booking is where it is answered', async () => {
    // Ahmed's answer on the card «إرسال دعوة بدون موعد زيارة متاح» (14 Dec): the invitation may be
    // sent, and what waits for the slots is the campaign's start, not the invitation. An earlier rule
    // refused it here; this pins the newer one, so the next reader does not tighten it back.
    await setHours([{ kind: 'OPENING', dayOfWeek: 0, isClosed: false, opensAt: '10:00', closesAt: '23:00' }]);
    const campaignId = await liveCampaign('حملة بلا مواعيد زيارة');

    const sent = await invite(campaignId, [await anApprovedInfluencer()]);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(await invitationsOf(campaignId)).toHaveLength(1);
    // No window was invented for a branch that promises none.
    expect(await windowsOfBranch()).toHaveLength(0);

    // And the missing calendar is answered where it is real: at the booking, in her words, not as a
    // bare error that reads like the app is broken.
    const [invitation] = await invitationsOf(campaignId);
    // She can accept it, which is the whole point of sending it: the acceptance is not blocked by the
    // missing calendar.
    const campaigns = ctx.app.get(CampaignsService);
    await campaigns.acceptInvitation(invitation.id);
    await expect(campaigns.bookVisit(invitation.id, new Date(Date.now() + 86_400_000))).rejects.toThrow(
      /لم ينشر المعلن مواعيد الزيارة/,
    );
  });
});
