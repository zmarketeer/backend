import { beforeEach } from 'vitest';
import request from 'supertest';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { createSeededTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';
import { ChatService } from '../src/modules/chat/chat.service.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const staff = () => headers(seed.staffToken, seed.brandId);
const influencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });
/** Brands can no longer self-activate: the platform does it through its own route. */
const activateAsPlatform = (id: string) => request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(platform()).send({ status: 'ACTIVE' });
/**
 * Where a brand can still invite. Inviting is allowed only while the responses are being collected: from
 * AWAITING_PAYMENT onward the cost is fixed, and on a running campaign an invitation is someone nobody was
 * charged for who still accrues a settlement.
 */
const collectAsPlatform = (id: string) => request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(platform()).send({ status: 'COLLECTING_RESPONSES' });

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 120000);
afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  // The seed carries influencers from more than one country, and a campaign is priced and paid in one.
  // Most of this file is about other rules, so everyone starts in the brand's own country and the two
  // tests that are about countries move whoever they need.
  await ctx.db.update(schema.influencers).set({ countryCode: 'EG' }).where(eq(schema.influencers.isVisible, true));
});

const createCampaign = (overrides: Record<string, unknown> = {}) =>
  request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Test campaign', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing', ...overrides });

describe('campaigns', () => {
  it('refuses a campaign that would mix currencies', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId))
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Mixed', startsOn: dayFrom(1), endsOn: dayFrom(21), branchIds: seed.mixedCurrencyBranchIds });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('currencies');
  });

  it('saves the invitation deadline the edit screen sends, instead of answering success and keeping the old one', async () => {
    const created = await createCampaign({ invitationDeadline: dayFrom(5) });
    expect(created.status).toBe(201);
    const target = dayFrom(9);
    const patched = await request(ctx.http()).patch(`/v1/brand/campaigns/${created.body.id}`).set(brand()).send({ invitationDeadline: target });
    expect(patched.status).toBe(200);
    expect(patched.body.invitationDeadline).toBe(target);
    // Read the row, not only the response: the defect was a PATCH that answered with a value the column did
    // not hold.
    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(row.invitationDeadline).toBe(target);
  });

  it('refuses a deadline in the past, and one after the day the campaign ends', async () => {
    const created = await createCampaign({ invitationDeadline: dayFrom(5) });
    const past = await request(ctx.http()).patch(`/v1/brand/campaigns/${created.body.id}`).set(brand()).send({ invitationDeadline: dayFrom(-1) });
    expect(past.status).toBe(400);
    expect(past.body.code).toBe('DEADLINE_IN_PAST');
    // A refusal a screen can act on: the field it is about, in the same `issues` shape the validation pipe
    // returns. Without it the wizard can only draw its generic banner - which is what it did on 2026-12-28.
    expect(past.body.issues).toEqual([
      expect.objectContaining({ path: ['invitationDeadline'], code: 'DEADLINE_IN_PAST' }),
    ]);

    const afterEnd = await request(ctx.http()).patch(`/v1/brand/campaigns/${created.body.id}`).set(brand()).send({ invitationDeadline: dayFrom(40) });
    expect(afterEnd.status).toBe(400);
    expect(afterEnd.body.code).toBe('DEADLINE_AFTER_END');
    expect(afterEnd.body.issues).toEqual([
      expect.objectContaining({ path: ['invitationDeadline'], code: 'DEADLINE_AFTER_END' }),
    ]);

    // The stored value did not move on either refusal.
    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(row.invitationDeadline).toBe(dayFrom(5));
  });

  it('saves a draft again when the past deadline is the one it already carries, and still refuses a new past date', async () => {
    // The wizard saves the whole form, so a campaign written with a past deadline - which create allows on purpose,
    // for backfilling - was refused on its own next save, with a refusal the portal could not attribute. On
    // 2026-12-28 that blocked a draft save the person had no way to fix.
    const past = dayFrom(-8);
    const created = await createCampaign({ invitationDeadline: past });
    expect(created.status).toBe(201);

    const again = await request(ctx.http())
      .patch(`/v1/brand/campaigns/${created.body.id}`)
      .set(brand())
      .send({ name: 'Renamed', invitationDeadline: past });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.invitationDeadline).toBe(past);

    // A different past date is somebody typing one, and that is still refused - with the field named.
    const typed = await request(ctx.http())
      .patch(`/v1/brand/campaigns/${created.body.id}`)
      .set(brand())
      .send({ invitationDeadline: dayFrom(-3) });
    expect(typed.status).toBe(400);
    expect(typed.body.code).toBe('DEADLINE_IN_PAST');
    expect(typed.body.issues).toEqual([expect.objectContaining({ path: ['invitationDeadline'] })]);
  });

  it('accepts a deadline that is only legal once the campaign ends later, and refuses the same deadline alone', async () => {
    const created = await createCampaign();
    // Ends on day 21. A deadline on day 30 is refused on its own...
    const alone = await request(ctx.http()).patch(`/v1/brand/campaigns/${created.body.id}`).set(brand()).send({ invitationDeadline: dayFrom(30) });
    expect(alone.body.code).toBe('DEADLINE_AFTER_END');
    // ...and accepted in the same patch that moves endsOn past it, because the rule is about the campaign's
    // endsOn when the write lands, not the one it had when the screen was drawn.
    const together = await request(ctx.http())
      .patch(`/v1/brand/campaigns/${created.body.id}`)
      .set(brand())
      .send({ endsOn: dayFrom(40), invitationDeadline: dayFrom(30) });
    expect(together.status).toBe(200);
    expect(together.body.invitationDeadline).toBe(dayFrom(30));
  });

  it('derives the campaign currency from its branches', async () => {
    const res = await createCampaign();
    expect(res.status).toBe(201);
    expect(res.body.currency).toBe('EGP');
    expect(res.body.status).toBe('DRAFT');
  });

  it('refuses branches from another brand', async () => {
    const res = await createCampaign({ branchIds: seed.mixedCurrencyBranchIds });
    expect(res.status).toBe(400);
  });

  it('rejects an end date before the start date', async () => {
    const res = await createCampaign({ startsOn: dayFrom(21), endsOn: dayFrom(-9) });
    expect(res.status).toBe(400);
  });

  it('deletes a draft, and refuses to delete anything that was approved, paid or launched', async () => {
    const draft = await createCampaign({ name: 'Abandoned draft' });
    expect(draft.status).toBe(201);
    const removed = await request(ctx.http()).delete(`/v1/brand/campaigns/${draft.body.id}`).set(brand());
    expect(removed.status).toBe(200);
    expect(removed.body.deleted).toBe(true);
    const gone = await request(ctx.http()).get(`/v1/brand/campaigns/${draft.body.id}`).set(brand());
    expect(gone.status).toBe(404);

    // A campaign that was launched keeps its record: invitations exist against it and a delete would
    // take that out from under whoever holds them.
    const live = await createCampaign({ name: 'Live campaign' });
    await activateAsPlatform(live.body.id);
    const refused = await request(ctx.http()).delete(`/v1/brand/campaigns/${live.body.id}`).set(brand());
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('CAMPAIGN_NOT_DELETABLE');
    expect(refused.body.status).toBe('ACTIVE');

    // Another brand's draft is not found, so the id cannot be confirmed either way.
    const foreign = await createCampaign({ name: 'Not yours' });
    const peek = await request(ctx.http()).delete(`/v1/brand/campaigns/${foreign.body.id}`).set(headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId));
    expect(peek.status).toBe(404);
  });

  it('enforces the campaign state machine', async () => {
    const created = await createCampaign({ name: 'State machine' });
    const id = created.body.id;
    const skip = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COMPLETED' });
    expect(skip.status).toBe(409);
    const submit = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
    expect(submit.status).toBe(201);
    expect(submit.body.status).toBe('AWAITING_APPROVAL');
    // Withdrawing back to draft is allowed; jumping straight to active is not.
    const withdraw = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'DRAFT' });
    expect(withdraw.body.status).toBe('DRAFT');
    const bad = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'PAUSED' });
    expect(bad.status).toBe(409);
  });

  it('refuses to let a brand activate its own draft, and lets the platform do it', async () => {
    const created = await createCampaign({ name: 'No self activation' });
    const id = created.body.id;
    const self = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'ACTIVE' });
    expect(self.status).toBe(403);
    expect(JSON.stringify(self.body)).toContain('payment');
    const [before] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
    expect(before.status).toBe('DRAFT');
    const byAdmin = await request(ctx.http())
      .post(`/v1/admin/campaigns/${id}/status`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ status: 'ACTIVE' });
    expect(byAdmin.status).toBe(201);
    expect(byAdmin.body.status).toBe('ACTIVE');
  });

  it('only edits drafts', async () => {
    const created = await createCampaign({ name: 'Draft edit' });
    const ok = await request(ctx.http()).patch(`/v1/brand/campaigns/${created.body.id}`).set(brand()).send({ name: 'Renamed' });
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe('Renamed');
    await request(ctx.http()).post(`/v1/brand/campaigns/${created.body.id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
    const locked = await request(ctx.http()).patch(`/v1/brand/campaigns/${created.body.id}`).set(brand()).send({ name: 'Again' });
    expect(locked.status).toBe(409);
  });

  it('gives every invitation on the detail a creation time, so "most recent" is a fact rather than an array order', async () => {
    // The portal prefills the add-participant amount from the campaign's most recently agreed invitation. Without a
    // timestamp it could only read the last element, which is a guess it correctly refused to make - it fell back to
    // an empty field and said why. The field is on every invitation, not only the agreed ones: which are agreed is
    // the screen's own filter.
    const created = await createCampaign({ name: 'Invite timestamps' });
    await collectAsPlatform(created.body.id);
    await request(ctx.http())
      .post(`/v1/brand/campaigns/${created.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], offerNet: 7000, branchId: seed.branchIds[0] });

    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.invitations.length).toBeGreaterThan(0);
    for (const invitation of detail.body.invitations) {
      expect(typeof invitation.createdAt).toBe('string');
      // ISO 8601, and a real instant rather than a placeholder.
      expect(invitation.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      expect(Number.isNaN(Date.parse(invitation.createdAt))).toBe(false);
    }
    // And it is the row's own timestamp, not the request time: it matches what the database holds.
    const [row] = await ctx.db
      .select({ createdAt: schema.invitations.createdAt })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, created.body.id));
    expect(new Date(detail.body.invitations.find((i: any) => i.influencerId === seed.influencerProfileId).createdAt).getTime()).toBe(
      new Date(row.createdAt).getTime(),
    );
  });

  it('returns the selected branches on the campaign detail so the edit form can preselect them', async () => {
    const created = await createCampaign({ name: 'Detail branches' });
    expect(created.status).toBe(201);
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.branchIds).toEqual(created.body.branchIds);
    expect(detail.body.branchIds.length).toBeGreaterThan(0);
  });

  it('replaces the branch links when a draft is moved to another branch', async () => {
    const created = await createCampaign({ name: 'Rebranch' });
    const target = seed.branchIds[seed.branchIds.length - 1];
    const patched = await request(ctx.http())
      .patch(`/v1/brand/campaigns/${created.body.id}`)
      .set(brand())
      .send({ branchIds: [target] });
    expect(patched.status).toBe(200);
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(detail.body.branchIds).toEqual([target]);
  });

  it('refuses a branch change that would switch the campaign currency', async () => {
    const created = await createCampaign({ name: 'Currency swap' });
    const patched = await request(ctx.http())
      .patch(`/v1/brand/campaigns/${created.body.id}`)
      .set(brand())
      .send({ branchIds: seed.mixedCurrencyBranchIds });
    expect(patched.status).toBe(400);
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(detail.body.branchIds).toEqual(created.body.branchIds);
  });

  it('only invites from an active campaign and skips duplicates', async () => {
    const draft = await createCampaign({ name: 'Invite draft' });
    const tooEarly = await request(ctx.http())
      .post(`/v1/brand/campaigns/${draft.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId] });
    expect(tooEarly.status).toBe(409);

    const active = await createCampaign({ name: 'Invite active' });
    await collectAsPlatform(active.body.id);
    const first = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], offerNet: 8500, branchId: seed.branchIds[0] });
    expect(first.status).toBe(201);
    expect(first.body.created).toBe(1);
    expect(first.body.invitations[0].offerNet).toBe(8500);

    const again = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(again.body.created).toBe(0);
    expect(again.body.skipped).toBe(1);
  });

  it('invites while the campaign is collecting responses, and refuses once the cost is fixed', async () => {
    const collecting = await createCampaign({ name: 'Invite while collecting' });
    const submitted = await request(ctx.http())
      .post(`/v1/brand/campaigns/${collecting.body.id}/status`)
      .set(brand())
      .send({ status: 'COLLECTING_RESPONSES' });
    expect(submitted.status).toBe(201);
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${collecting.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(invited.status).toBe(201);
    expect(invited.body.created).toBe(1);

    // The answers are closed and the brand is being asked for a total: one more person now would change it.
    const closed = await request(ctx.http())
      .post(`/v1/brand/campaigns/${collecting.body.id}/status`)
      .set(brand())
      .send({ status: 'AWAITING_PAYMENT' });
    expect(closed.status).toBe(201);
    const refused = await request(ctx.http())
      .post(`/v1/brand/campaigns/${collecting.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('CAMPAIGN_COST_FIXED');
    expect(JSON.stringify(refused.body)).toContain('already fixed');

    // And on a campaign that is already running: the invitation would be someone nobody was charged for,
    // who still accrues a settlement, so the platform would be creating a liability it never billed.
    const paid = await request(ctx.http())
      .post(`/v1/brand/campaigns/${collecting.body.id}/status`)
      .set(brand())
      .send({ status: 'ACTIVE' });
    expect(paid.status).toBe(201);
    const onRunning = await request(ctx.http())
      .post(`/v1/brand/campaigns/${collecting.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(onRunning.status).toBe(409);
    expect(onRunning.body.code).toBe('CAMPAIGN_COST_FIXED');
  });

  it('sends a 48-hour window by default and refuses a longer one', async () => {
    const active = await createCampaign({ name: 'Window default', startsOn: dayFrom(10) });
    await collectAsPlatform(active.body.id);
    const before = Date.now();
    const sent = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(sent.status).toBe(201);
    const expiresAt = new Date(sent.body.invitations[0].expiresAt).getTime();
    // Forty-eight hours, to the minute: the default is the maximum, not a shorter guess.
    expect(expiresAt - before).toBeGreaterThan(47 * 60 * 60 * 1000);
    expect(expiresAt - before).toBeLessThanOrEqual(48 * 60 * 60 * 1000 + 60 * 1000);

    // A window longer than the ceiling is refused rather than quietly shortened.
    const longer = await createCampaign({ name: 'Window too long', startsOn: dayFrom(10) });
    await collectAsPlatform(longer.body.id);
    const refused = await request(ctx.http())
      .post(`/v1/brand/campaigns/${longer.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0], expiresInHours: 49 });
    expect(refused.status).toBe(400);
  });

  it('takes the default window from the platform setting', async () => {
    // The console writes this key and the brand's panel leaves the number out, so the platform's number
    // is the one that has to reach the invitation. Without the setting being read, this case sees the
    // forty-eight hour constant instead of six hours.
    const put = await request(ctx.http()).put('/v1/admin/settings/invitations').set(platform()).send({ defaultValidityHours: 6 });
    expect(put.status).toBe(200);
    try {
      const active = await createCampaign({ name: 'Window from setting', startsOn: dayFrom(10) });
      await collectAsPlatform(active.body.id);
      const before = Date.now();
      const sent = await request(ctx.http())
        .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
        .set(brand())
        .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
      expect(sent.status).toBe(201);
      const expiresAt = new Date(sent.body.invitations[0].expiresAt).getTime();
      expect(expiresAt - before).toBeGreaterThan(5 * 60 * 60 * 1000);
      expect(expiresAt - before).toBeLessThanOrEqual(6 * 60 * 60 * 1000 + 60 * 1000);
    } finally {
      // The key is platform-wide, so it goes back to the shipped value in the same case: a suite that
      // left it at six hours would quietly change what every later invitation means.
      await request(ctx.http()).put('/v1/admin/settings/invitations').set(platform()).send({ defaultValidityHours: 48 });
    }
  });

  it('honours the window the caller asked for, and refuses a campaign that has already begun', async () => {
    const active = await createCampaign({ name: 'Window clamped' });
    await collectAsPlatform(active.body.id);
    // A campaign that starts tomorrow: the branch is in Cairo, so its first instant is Cairo midnight.
    await ctx.db.update(schema.campaigns).set({ startsOn: dayFrom(1) }).where(eq(schema.campaigns.id, active.body.id));
    const sent = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0], expiresInHours: 48 });
    expect(sent.status).toBe(201);
    const expiresAt = new Date(sent.body.invitations[0].expiresAt);
    // The 48 hours the caller asked for are honoured, and the campaign's start day no longer caps them: a start
    // date is a reason a visit cannot be booked, not a reason an offer cannot be answered (#440).
    const hours = (expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(47);
    expect(hours).toBeLessThan(49);

    // And once the campaign has started, there is no invitation to give at all.
    await ctx.db.update(schema.campaigns).set({ startsOn: dayFrom(-1) }).where(eq(schema.campaigns.id, active.body.id));
    const started = await createCampaign({ name: 'Already started' });
    await collectAsPlatform(started.body.id);
    await ctx.db.update(schema.campaigns).set({ startsOn: dayFrom(-1) }).where(eq(schema.campaigns.id, started.body.id));
    const refused = await request(ctx.http())
      .post(`/v1/brand/campaigns/${started.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('CAMPAIGN_ALREADY_STARTED');
  });

  it('rejects unknown influencers on invite', async () => {
    const active = await createCampaign({ name: 'Invite unknown' });
    await collectAsPlatform(active.body.id);
    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: ['00000000-0000-4000-8000-000000000000'], branchId: seed.branchIds[0] });
    expect(res.status).toBe(400);
  });
});

  /**
   * The campaign card shows how many influencers were invited and how many took the offer, as one
   * ratio. Both counts have to come from the list the screen already reads, and a campaign with no
   * invitations has to read zero rather than nothing at all.
   */
  it('counts invitations and acceptances on the campaign list', async () => {
    const created = await createCampaign({ name: 'Counting campaign' });
    const res = await request(ctx.http()).get('/v1/brand/campaigns').set(brand());
    expect(res.status).toBe(200);

    const empty = res.body.find((row: { id: string }) => row.id === created.body.id);
    expect(empty).toMatchObject({ invited: 0, accepted: 0 });

    // Count the invitations straight from the rows, then find a campaign that actually has an
    // acceptance: one with zero of them would pass whatever the query returned.
    const invites = await ctx.db
      .select({ campaignId: schema.invitations.campaignId, status: schema.invitations.status })
      .from(schema.invitations);
    const counted = new Map<string, { invited: number; accepted: number }>();
    for (const row of invites) {
      const tally = counted.get(row.campaignId) ?? { invited: 0, accepted: 0 };
      tally.invited += 1;
      if (row.status === 'ACCEPTED' || row.status === 'COMPLETED') tally.accepted += 1;
      counted.set(row.campaignId, tally);
    }
    const chosen = res.body.find((row: { id: string }) => (counted.get(row.id)?.accepted ?? 0) > 0);
    expect(chosen).toBeTruthy();
    expect(chosen.invited).toBe(counted.get(chosen.id)?.invited);
    expect(chosen.accepted).toBe(counted.get(chosen.id)?.accepted);

    // Reach is the same sum the campaign report shows, so it has to come from the same rows.
    const metrics = await ctx.db
      .select({ campaignId: schema.campaignDailyMetrics.campaignId, reach: schema.campaignDailyMetrics.reach })
      .from(schema.campaignDailyMetrics);
    const reachByCampaign = new Map<string, number>();
    for (const row of metrics) reachByCampaign.set(row.campaignId, (reachByCampaign.get(row.campaignId) ?? 0) + row.reach);
    expect(chosen.reach).toBeGreaterThan(0);
    expect(chosen.reach).toBe(reachByCampaign.get(chosen.id) ?? 0);
  });

describe('invitation, check-in and coverage flow', () => {
  let campaignId: string;
  let invitationId: string;

  it('pages the campaign list and reports the total the filter matches', async () => {
    expect((await createCampaign({ name: 'Paged search campaign' })).status).toBe(201);
    const page = await request(ctx.http()).get('/v1/brand/campaigns/search?pageSize=1').set(brand());
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.limit).toBe(1);
    // The count is the brand's campaigns, not the single row this page drew.
    const all = await request(ctx.http()).get('/v1/brand/campaigns').set(brand());
    expect(page.body.total).toBe(all.body.length);
    expect(page.body.total).toBeGreaterThan(1);

    const named = await request(ctx.http()).get('/v1/brand/campaigns/search?q=Paged').set(brand());
    expect(named.body.items.every((row: { name: string }) => row.name.includes('Paged'))).toBe(true);
    expect(named.body.total).toBeGreaterThanOrEqual(1);

    const drafts = await request(ctx.http()).get('/v1/brand/campaigns/search?status=DRAFT').set(brand());
    expect(drafts.body.items.every((row: { status: string }) => row.status === 'DRAFT')).toBe(true);
    // A tab with nothing in it reads 0 rather than the previous page's rows.
    expect((await request(ctx.http()).get('/v1/brand/campaigns/search?status=CANCELED').set(brand())).body.total).toBe(0);
  });

  it('runs the whole flow end to end', async () => {
    // The invitation carries her posted rate and the acceptance accrues it, so the campaign's budget has
    // to cover that rate: 50,000 is below the seeded 55,000 and the acceptance would be refused by the
    // budget ceiling, which is a different rule from the flow this case is about.
    //
    // The campaign names the two posts this case actually delivers, and each coverage below answers one of
    // them by key. It used to name a single deliverable keyed `post` and then deliver an Instagram Story and
    // a TikTok Video, which the campaign never asked for; the create gate now catches exactly that, and the
    // invitation closes only when every slot it was given has an approved coverage.
    const created = await createCampaign({
      name: 'Flow campaign',
      budget: 80_000,
      deliverables: [
        { key: 'story', platform: 'INSTAGRAM', format: 'STORY', quantity: 1 },
        { key: 'video', platform: 'TIKTOK', format: 'VIDEO', quantity: 1 },
      ],
    });
    campaignId = created.body.id;
    await collectAsPlatform(campaignId);
    // The staff member who scans the QR belongs to one branch, so the invitation names it rather
    // than taking the campaign's default and landing on the other one.
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(invited.status).toBe(201);
    invitationId = invited.body.invitations[0].id;
    // The invitation goes out while responses are being collected; the campaign runs from here.
    await activateAsPlatform(campaignId);

    const list = await request(ctx.http()).get('/v1/influencer/invitations').set(influencer());
    expect(list.status).toBe(200);
    expect(list.body.some((i: any) => i.id === invitationId)).toBe(true);

    // The app's offer card shows the brand line and picks its icon from the brand industry.
    const [campaignRow] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
    await ctx.db.update(schema.brands).set({ industry: 'FOOD' }).where(eq(schema.brands.id, campaignRow.brandId));
    const withBrand = await request(ctx.http()).get('/v1/influencer/invitations').set(influencer());
    const brandRow = withBrand.body.find((i: any) => i.id === invitationId);
    expect(typeof brandRow.brandName).toBe('string');
    expect(brandRow.trackingCode === null || typeof brandRow.trackingCode === 'string').toBe(true);
    expect(brandRow.brandName.length).toBeGreaterThan(0);
    expect(brandRow.brandIndustry).toBe('FOOD');

    // The visit flow writes every time on the branch's own clock, so the payload has to say which
    // country the branch sits in, and the detail has to agree with the list.
    expect(['EG', 'SA']).toContain(brandRow.branchCountry);
    expect(typeof brandRow.branchCity).toBe('string');
    const detailRow = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}`).set(influencer());
    expect(detailRow.status).toBe(200);
    expect(detailRow.body.branch.branchCountry).toBe(brandRow.branchCountry);

    // The picker reads the branch's windows and the places left on each day, counted the way the
    // booking rule counts them, so a slot it offers can never be refused.
    expect(detailRow.body.visitWindows.length).toBeGreaterThan(0);
    expect(detailRow.body.visitAvailability.length).toBeGreaterThan(0);
    for (const row of detailRow.body.visitAvailability) {
      const window = detailRow.body.visitWindows.find((w: any) => w.dayOfWeek === row.dayOfWeek && w.startsAt === row.startsAt);
      expect(window, `availability ${row.date} ${row.startsAt} names no window`).toBeDefined();
      expect(row.remaining).toBeGreaterThanOrEqual(0);
      expect(row.remaining).toBeLessThanOrEqual(window.maxVisitors);
      // The date is the branch's own day, so the weekday it carries has to match the window's.
      expect(new Date(`${row.date}T00:00:00Z`).getUTCDay()).toBe(row.dayOfWeek);
    }

    // Coverage before check-in is refused.
    const early = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/coverages`)
      .set(influencer())
      .send({ platform: 'INSTAGRAM', format: 'POST', url: 'https://example.com/post' });
    expect(early.status).toBe(403);

    const accepted = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(accepted.body.status).toBe('COMPLETED');
    const twice = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(twice.status).toBe(409);

    // Accepting is what opens the thread between her and the brand: her app already says so, and
    // before this nothing wrote the row. She sees it on her side, the brand sees the same thread on
    // its own, and the accept that was refused with 409 did not open a second one.
    const herList = await request(ctx.http()).get('/v1/influencer/conversations').set(influencer());
    const brandThreads = herList.body.items.filter((row: any) => row.kind === 'BRAND_INFLUENCER');
    expect(brandThreads).toHaveLength(1);
    expect(brandThreads[0].participants.influencer.id).toBe(seed.influencerProfileId);
    expect(brandThreads[0].participants.brand.id).toBeTruthy();
    expect(brandThreads[0].lastMessage).toBeNull();
    const brandList = await request(ctx.http()).get('/v1/brand/conversations').set(brand());
    const same = brandList.body.items.filter((row: any) => row.id === brandThreads[0].id);
    expect(same).toHaveLength(1);
    expect(same[0].participants.influencer.name).toBeTruthy();
    expect(same[0].kind).toBe('BRAND_INFLUENCER');

    // A visit is booked into one of the branch's visit windows, so the branch has to have them.
    const slotOf = (at: Date) => {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(at);
      const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
      const hour = get('hour') === '24' ? '00' : get('hour');
      const dayOfWeek = new Date(`${get('year')}-${get('month')}-${get('day')}T00:00:00Z`).getUTCDay();
      return { dayOfWeek, hhmm: `${hour}:${get('minute')}`, minutes: Number(hour) * 60 + Number(get('minute')) };
    };
    const now = new Date();
    await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, seed.branchIds[0]));

    // No windows at all refuses rather than accepting any date.
    const noWindows = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/book-visit`)
      .set(influencer())
      .send({ visitAt: now.toISOString() });
    expect(noWindows.status).toBe(409);
    expect(noWindows.body.message).toMatch(/لم ينشر المعلن مواعيد الزيارة/);

    // A window that does not cover the requested time refuses too, rather than taking the booking.
    const tomorrow = new Date(now.getTime() + 24 * 3600_000);
    const target = new Date(tomorrow.getTime() + (3 * 60 - slotOf(tomorrow).minutes) * 60_000);
    const targetSlot = slotOf(target);
    // A window on today's day that does not cover the moment being booked, so the refusal is about
    // the time rather than about the branch having no windows that day.
    const nowSlot = slotOf(now);
    const narrow = nowSlot.minutes >= 60 ? { startsAt: '00:00', endsAt: '00:30' } : { startsAt: '12:00', endsAt: '13:00' };
    await ctx.db
      .insert(schema.visitWindows)
      .values({ branchId: seed.branchIds[0], dayOfWeek: nowSlot.dayOfWeek, startsAt: narrow.startsAt, endsAt: narrow.endsAt, maxVisitors: 1 });
    await ctx.db
      .insert(schema.visitWindows)
      .values({ branchId: seed.branchIds[0], dayOfWeek: targetSlot.dayOfWeek, startsAt: '02:00', endsAt: '04:00', maxVisitors: 1 });
    const outside = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/book-visit`)
      .set(influencer())
      .send({ visitAt: now.toISOString() });
    expect(outside.status).toBe(409);
    expect(outside.body.message).toMatch(/outside this branch visit windows/i);

    // A full window refuses the next booking: the place is counted inside the booking transaction.
    const occupying = await createCampaign({ name: 'Occupied window' });
    await collectAsPlatform(occupying.body.id);
    const occupyingInvite = await request(ctx.http())
      .post(`/v1/brand/campaigns/${occupying.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    const occupyingId = occupyingInvite.body.invitations[0].id;
    await ctx.db
      .update(schema.invitations)
      .set({ status: 'COMPLETED', executionStatus: 'BOOKED', visitAt: target })
      .where(eq(schema.invitations.id, occupyingId));
    const full = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/book-visit`)
      .set(influencer())
      .send({ visitAt: target.toISOString() });
    expect(full.status).toBe(409);
    expect(full.body.message).toMatch(/fully booked/i);
    // Clearing the occupied place lets the same booking through.
    await ctx.db
      .update(schema.invitations)
      .set({ status: 'COMPLETED', executionStatus: 'NOT_BOOKED', visitAt: null })
      .where(eq(schema.invitations.id, occupyingId));

    const booked = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/book-visit`)
      .set(influencer())
      .send({ visitAt: target.toISOString() });
    expect(booked.status).toBe(201);
    expect(booked.body.executionStatus).toBe('BOOKED');
    expect(booked.body.qrToken).toBeTruthy();
    expect(booked.body.couponCode).toMatch(/^ZM-/);

    // The visit screen reads one invitation: branch, both sets of working hours, and a scannable QR.
    const detail = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}`).set(influencer());
    expect(detail.status).toBe(200);
    expect(detail.body.branch.name).toBeTruthy();
    expect(Array.isArray(detail.body.hours.opening)).toBe(true);
    // Visit times come from the branch's windows, which carry capacity; the visit hours are gone.
    expect(detail.body.hours.visit).toBeUndefined();
    expect(detail.body.visitWindows.length).toBeGreaterThan(0);
    expect(detail.body.qrPng).toMatch(/^data:image\/png;base64,/);
    // The code the QR encodes travels with the QR: it is what the screen prints beside the barcode when a
    // scanner will not read it, and the list already sends it to her.
    expect(detail.body.qrToken).toBe(booked.body.qrToken);
    // And the detail is not a subset of its own list row: every field the list sends is here too. That is the
    // rule this defect broke, so it is asserted rather than assumed.
    const listResponse = await request(ctx.http()).get('/v1/influencer/invitations').set(influencer());
    // The list answers an array, so this reads the row the same way the app does.
    const listRow = (Array.isArray(listResponse.body) ? listResponse.body : listResponse.body.items).find((row: any) => row.id === invitationId);
    expect(listRow).toBeTruthy();
    for (const key of Object.keys(listRow)) {
      expect(Object.prototype.hasOwnProperty.call(detail.body, key), `detail is missing ${key}, which the list sends`).toBe(true);
    }

    // Lateness is a reading, not a state: the same booked visit is late only once its date passes.
    const onTime = await request(ctx.http()).get('/v1/influencer/invitations').set(influencer());
    expect(onTime.body.find((i: any) => i.id === invitationId).late).toBe(false);
    // The brand's campaign page reads the same lateness from the same rule, in the branch's day.
    const brandOnTime = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
    expect(brandOnTime.body.invitations.find((i: any) => i.id === invitationId).late).toBe(false);
    await ctx.db
      .update(schema.invitations)
      .set({ visitAt: new Date(Date.now() - 24 * 3600_000) })
      .where(eq(schema.invitations.id, invitationId));
    const lateRow = await request(ctx.http()).get('/v1/influencer/invitations').set(influencer());
    expect(lateRow.body.find((i: any) => i.id === invitationId).late).toBe(true);
    const brandLate = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
    expect(brandLate.body.invitations.find((i: any) => i.id === invitationId).late).toBe(true);
    const lateDetail = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}`).set(influencer());
    expect(lateDetail.body.late).toBe(true);
    await ctx.db.update(schema.invitations).set({ visitAt: new Date() }).where(eq(schema.invitations.id, invitationId));

    // An invitation that is not his own is a 404, not someone else's visit data.
    const missing = await request(ctx.http()).get('/v1/influencer/invitations/00000000-0000-4000-8000-000000000000').set(influencer());
    expect(missing.status).toBe(404);

    // Another brand's staff cannot check this visit in.
    const wrongBrand = await request(ctx.http())
      .post('/v1/brand/checkin')
      .set(headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId))
      .send({ token: booked.body.qrToken });
    expect(wrongBrand.status).toBe(404);

    const checked = await request(ctx.http()).post('/v1/brand/checkin').set(staff()).send({ token: booked.body.qrToken });
    expect(checked.status).toBe(201);
    expect(checked.body.executionStatus).toBe('CHECKED_IN');

    const again = await request(ctx.http()).post('/v1/brand/checkin').set(staff()).send({ token: booked.body.qrToken });
    expect(again.status).toBe(409);

    const coverage = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/coverages`)
      .set(influencer())
      .send({ platform: 'INSTAGRAM', format: 'STORY', deliverableKey: 'story', url: 'https://example.com/story' });
    expect(coverage.status).toBe(201);
    expect(coverage.body.status).toBe('PENDING');

    const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(invitation.executionStatus).toBe('CONTENT_SUBMITTED');

    // A rejection promises a reason in the button's own words, so one without it is refused. A
    // revision request may go without words, which is why this guard moved off that status.
    const noReason = await request(ctx.http())
      .patch(`/v1/brand/coverages/${coverage.body.id}`)
      .set(brand())
      .send({ status: 'REJECTED' });
    expect(noReason.status).toBe(400);

    const revision = await request(ctx.http())
      .patch(`/v1/brand/coverages/${coverage.body.id}`)
      .set(brand())
      .send({ status: 'REVISION_REQUESTED', feedback: 'Add the branch tag' });
    expect(revision.status).toBe(200);
    expect(revision.body.feedback).toBe('Add the branch tag');

    // A second coverage keeps the invitation in review until that one is decided too.
    const second = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/coverages`)
      .set(influencer())
      .send({ platform: 'TIKTOK', format: 'VIDEO', deliverableKey: 'video', url: 'https://example.com/video' });
    expect(second.status).toBe(201);

    const approved = await request(ctx.http())
      .patch(`/v1/brand/coverages/${coverage.body.id}`)
      .set(brand())
      .send({ status: 'APPROVED' });
    expect(approved.body.status).toBe('APPROVED');
    const [stillReviewing] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(stillReviewing.executionStatus).toBe('CONTENT_SUBMITTED');

    const secondApproved = await request(ctx.http())
      .patch(`/v1/brand/coverages/${second.body.id}`)
      .set(brand())
      .send({ status: 'APPROVED' });
    expect(secondApproved.body.status).toBe('APPROVED');
    const [published] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(published.executionStatus).toBe('CONTENT_APPROVED');

    const hub = await request(ctx.http()).get('/v1/brand/coverages/search?status=APPROVED&pageSize=100').set(brand());
    expect(hub.status).toBe(200);
    expect(hub.body.items.some((c: any) => c.id === coverage.body.id)).toBe(true);

    // The queue can be narrowed to one campaign, which is how a brand reaches it from the campaign page.
    const scoped = await request(ctx.http()).get(`/v1/brand/coverages/search?campaignId=${campaignId}&pageSize=100`).set(brand());
    expect(scoped.status).toBe(200);
    expect(scoped.body.items.length).toBeGreaterThan(0);
    expect(scoped.body.items.every((c: any) => c.campaignId === campaignId)).toBe(true);
    const elsewhere = await request(ctx.http())
      .get('/v1/brand/coverages/search?campaignId=00000000-0000-4000-8000-000000000000')
      .set(brand());
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.body.items).toHaveLength(0);
    expect(elsewhere.body.total).toBe(0);

    const completed = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(completed.status).toBe(409);
  });

  it('pages the coverage queue and reports the total the filter matches', async () => {
    // A campaign of this brand that already has coverages, plus two more rows on one of its
    // invitations written seconds apart, so each page boundary has a row on both sides.
    const [existing] = await ctx.db
      .select({ invitationId: schema.coverages.invitationId, campaignId: schema.invitations.campaignId })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.campaigns.brandId, seed.brandId))
      .limit(1);
    expect(existing).toBeTruthy();
    const stamp = Date.now();
    await ctx.db.insert(schema.coverages).values([
      { invitationId: existing.invitationId, platform: 'INSTAGRAM', format: 'POST', deliverableKey: 'INSTAGRAM:POST', url: 'https://example.com/paged-a', createdAt: new Date(stamp - 3000) },
      { invitationId: existing.invitationId, platform: 'TIKTOK', format: 'VIDEO', deliverableKey: 'TIKTOK:VIDEO', url: 'https://example.com/paged-b', createdAt: new Date(stamp - 2000) },
    ]);

    // The total is the campaign's coverages, counted by the server rather than taken from one page.
    const queue = await request(ctx.http()).get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&pageSize=100`).set(brand());
    expect(queue.status).toBe(200);
    const total = queue.body.total;
    expect(total).toBeGreaterThanOrEqual(3);

    const first = await request(ctx.http())
      .get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&page=1&pageSize=2`)
      .set(brand());
    expect(first.status).toBe(200);
    expect(first.body.page).toBe(1);
    expect(first.body.pageSize).toBe(2);
    // The count is the filter's, not the page's: two rows came back out of a larger total.
    expect(first.body.total).toBe(total);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.items.every((row: any) => row.campaignId === existing.campaignId)).toBe(true);
    // Same columns as the queue, so the table does not have to treat a page differently.
    expect(first.body.items[0].influencerName).toBeTruthy();

    const second = await request(ctx.http())
      .get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&page=2&pageSize=2`)
      .set(brand());
    expect(second.body.total).toBe(total);
    const firstIds = first.body.items.map((row: any) => row.id);
    expect(second.body.items.some((row: any) => firstIds.includes(row.id))).toBe(false);

    // Past the end the total still tells the truth: the list is finished, the filter is not empty.
    const past = await request(ctx.http())
      .get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&page=99&pageSize=2`)
      .set(brand());
    expect(past.status).toBe(200);
    expect(past.body.items).toHaveLength(0);
    expect(past.body.total).toBe(total);

    // A page size outside the bound is refused rather than silently clamped to the whole brand.
    const oversized = await request(ctx.http()).get('/v1/brand/coverages/search?pageSize=5000').set(brand());
    expect(oversized.status).toBe(400);
  });

  it('pages a set written in the same instant without repeating or dropping a row', async () => {
    // Every row below shares one timestamp, so time alone cannot order them. Without a tiebreaker the
    // database is free to answer each page in a different order, and a reader paging through sees one
    // row twice and never sees another.
    const [existing] = await ctx.db
      .select({ invitationId: schema.coverages.invitationId, campaignId: schema.invitations.campaignId })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.campaigns.brandId, seed.brandId))
      .limit(1);
    expect(existing).toBeTruthy();
    const stamp = new Date(Date.now() - 60_000);
    await ctx.db.insert(schema.coverages).values(
      Array.from({ length: 6 }, (_, i) => ({
        invitationId: existing.invitationId,
        platform: 'INSTAGRAM' as const,
        format: 'POST',
        deliverableKey: `TIED:${i}`,
        url: `https://example.com/tied-${i}`,
        createdAt: stamp,
      })),
    );

    const queue = await request(ctx.http())
      .get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&pageSize=100`)
      .set(brand());
    const total: number = queue.body.total;
    expect(total).toBeGreaterThanOrEqual(6);

    // One row per page walks the whole list: every row once, no row twice.
    const seen: string[] = [];
    for (let page = 1; page <= total; page += 1) {
      const one = await request(ctx.http())
        .get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&page=${page}&pageSize=1`)
        .set(brand());
      expect(one.status).toBe(200);
      expect(one.body.items).toHaveLength(1);
      seen.push(one.body.items[0].id);
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  it('filters the coverage queue by channel and counts every channel in its facets', async () => {
    const [existing] = await ctx.db
      .select({ campaignId: schema.invitations.campaignId })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.campaigns.brandId, seed.brandId))
      .limit(1);
    expect(existing).toBeTruthy();

    const all = await request(ctx.http())
      .get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&pageSize=100`)
      .set(brand());
    expect(all.status).toBe(200);
    // Every channel the filter matches, so the chips can count without asking again.
    const facetTotal = all.body.facets.reduce((sum: number, facet: { count: number }) => sum + facet.count, 0);
    expect(facetTotal).toBe(all.body.total);

    const channel = all.body.facets[0].platform as string;
    const filtered = await request(ctx.http())
      .get(`/v1/brand/coverages/search?campaignId=${existing.campaignId}&platform=${channel}&pageSize=100`)
      .set(brand());
    expect(filtered.status).toBe(200);
    expect(filtered.body.items.every((row: { platform: string }) => row.platform === channel)).toBe(true);
    expect(filtered.body.total).toBe(all.body.facets.find((facet: { platform: string }) => facet.platform === channel).count);
    // The facets still count every channel while one is selected.
    expect(filtered.body.facets.length).toBe(all.body.facets.length);

    expect((await request(ctx.http()).get('/v1/brand/coverages/search?platform=NOPE').set(brand())).status).toBe(400);
  });

  it('counts tracking clicks and coupon redemptions', async () => {
    const [invitation] = await ctx.db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.id, invitationId));
    const before = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(eq(schema.campaignDailyMetrics.campaignId, campaignId));

    const track = await request(ctx.http()).get(`/v1/track/${invitation.trackingCode}`).redirects(0);
    expect(track.status).toBe(302);
    expect(track.headers.location).toBe('https://example.com/landing');

    const coupon = await request(ctx.http()).post('/v1/brand/coupons/redeem').set(staff()).send({ code: invitation.couponCode });
    expect(coupon.status).toBe(201);

    const after = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(eq(schema.campaignDailyMetrics.campaignId, campaignId));
    const sum = (rows: typeof after, field: 'clicks' | 'couponRedemptions' | 'visits') => rows.reduce((s, r) => s + r[field], 0);
    expect(sum(after, 'clicks')).toBe(sum(before, 'clicks') + 1);
    expect(sum(after, 'couponRedemptions')).toBe(sum(before, 'couponRedemptions') + 1);
    expect(sum(after, 'visits')).toBeGreaterThanOrEqual(1);

    const unknown = await request(ctx.http()).get('/v1/track/does-not-exist').redirects(0);
    expect(unknown.status).toBe(404);
  });

  it('builds a campaign report with KPIs, funnel and leaderboard', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/report`).set(brand());
    expect(res.status).toBe(200);
    const rows = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(eq(schema.campaignDailyMetrics.campaignId, campaignId));
    const reach = rows.reduce((s, r) => s + r.reach, 0);
    expect(res.body.kpis.reach).toBe(reach);
    expect(res.body.kpis.ctr === null || res.body.kpis.ctr >= 0).toBe(true);
    // The flow above ends with every coverage approved, so the execution sits at CONTENT_APPROVED now.
    expect(res.body.funnel.some((f: any) => f.status === 'CONTENT_APPROVED')).toBe(true);
    expect(res.body.topInfluencers.items.length).toBeGreaterThan(0);
    // The list is the top rows, so it says how many it drew and how many the campaign has.
    // The leaderboard draws the shared list page size now (20), not a constant of its own.
    expect(res.body.topInfluencers.limit).toBe(20);
    expect(res.body.topInfluencers.total).toBeGreaterThanOrEqual(res.body.topInfluencers.items.length);
    expect(res.body.brandSnapshots).toHaveProperty('before');
  });

  it('says a campaign has no figures yet instead of reporting zero reach', async () => {
    // A campaign nobody has read has no numbers. Zero is a measurement - the campaign reached nobody - and
    // printing it for an unread campaign tells a brand its money bought nothing.
    const fresh = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة بلا قراءة', startsOn: '2026-12-20', endsOn: '2026-12-27', budget: 10000, landingUrl: 'https://example.com/x', types: ['BRANCH_VISIT'] });
    expect(fresh.status).toBe(201);

    const report = await request(ctx.http()).get(`/v1/brand/campaigns/${fresh.body.id}/report`).set(brand());
    expect(report.status).toBe(200);
    expect(report.body.kpis.reach).toBeNull();
    expect(report.body.kpis.clicks).toBeNull();
    expect(report.body.kpis.couponRedemptions).toBeNull();
    expect(report.body.kpis.visits).toBeNull();
    expect(report.body.kpis.ctr).toBeNull();
    expect(report.body.kpis.redemptionRate).toBeNull();

    // The card in the list says the same thing rather than drawing a zero.
    const list = await request(ctx.http()).get('/v1/brand/campaigns/search?pageSize=50').set(brand());
    const card = list.body.items.find((item: any) => item.id === fresh.body.id);
    expect(card.reach).toBeNull();
  });

  it('lets branch staff read campaigns, scoped to her own branch, and refuses her the writes', async () => {
    // `campaigns.view` is a BRANCH-scoped code: the read is hers, the scope is what makes it safe. The write is
    // `campaigns.manage`, which is BRAND-scoped and no grant gives her.
    const res = await request(ctx.http()).get('/v1/brand/campaigns').set(staff());
    expect(res.status).toBe(200);
    const create = await request(ctx.http()).post('/v1/brand/campaigns').set(staff()).send({});
    expect(create.status).toBe(403);
  });

  it('stops accepting an invitation once the campaign deadline has passed, and sweeps it to EXPIRED', async () => {
    // The campaign's own last day for accepting an invitation, which is not the invitation's expiry: a
    // brand that stops taking answers on a date stops them on that date, whatever each invitation says.
    const [pending] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.status, 'PENDING')).limit(1);
    expect(pending).toBeDefined();
    const campaignId = pending.campaignId;
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await ctx.db.update(schema.campaigns).set({ invitationDeadline: yesterday }).where(eq(schema.campaigns.id, campaignId));
    try {
      // The refusal does not wait for the sweep: a clock that has passed is enough, so there is no window in
      // which the date has gone and the answer still lands.
      // Through the service rather than the route: the route is scoped to her own invitations, and the guard
      // being proved here is the deadline, not the ownership check the route already has tests for.
      const { CampaignsService } = await import('../src/modules/campaigns/campaigns.service.js');
      const campaigns = ctx.app.get(CampaignsService);
      await expect(campaigns.acceptInvitation(pending.id)).rejects.toMatchObject({ response: { code: 'INVITATION_DEADLINE_PASSED' } });

      const { expireInvitations } = await import('../src/worker/handlers.js');
      const result = await expireInvitations(ctx.db);
      expect(result.expired).toBeGreaterThanOrEqual(1);
      const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, pending.id));
      expect(after.status).toBe('EXPIRED');
    } finally {
      await ctx.db.update(schema.campaigns).set({ invitationDeadline: null }).where(eq(schema.campaigns.id, campaignId));
    }
  });

  it('shows a pending invitation as expired on the list the day the campaign stops taking answers', async () => {
    // Her own pending invitation, read from the list itself, so this cannot pass on a row that was never on
    // the list: the assertion below is about the same row the screen draws.
    const before = await request(ctx.http()).get('/v1/influencer/invitations').set(influencer());
    expect(before.status).toBe(200);
    const mine = before.body.find((row: any) => row.status === 'PENDING');
    expect(mine, 'the seed left this influencer without a pending invitation').toBeDefined();

    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await ctx.db.update(schema.campaigns).set({ invitationDeadline: yesterday }).where(eq(schema.campaigns.id, mine.campaignId));
    try {
      const after = await request(ctx.http()).get('/v1/influencer/invitations').set(influencer());
      const shown = after.body.find((row: any) => row.id === mine.id);
      expect(shown).toBeDefined();
      // No sweep has run between the two reads: the list answers EXPIRED on the clock alone, which is the
      // whole point - the accept path already refuses it, and the screen must not say otherwise.
      expect(shown.status).toBe('EXPIRED');

      // And the page that list row opens says the same thing: a list that reads EXPIRED opening a detail that
      // reads PENDING is a contradiction a person reports as a bug.
      const detail = await request(ctx.http()).get(`/v1/influencer/invitations/${mine.id}`).set(influencer());
      expect(detail.status).toBe(200);
      expect(detail.body.status).toBe('EXPIRED');
    } finally {
      await ctx.db.update(schema.campaigns).set({ invitationDeadline: null }).where(eq(schema.campaigns.id, mine.campaignId));
    }
  });

  it('expires unanswered invitations through the worker handler', async () => {
    const { expireInvitations } = await import('../src/worker/handlers.js');
    const [pending] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.status, 'PENDING')).limit(1);
    expect(pending).toBeDefined();
    await ctx.db
      .update(schema.invitations)
      .set({ expiresAt: new Date(Date.now() - 86_400_000) })
      .where(eq(schema.invitations.id, pending.id));
    const result = await expireInvitations(ctx.db);
    expect(result.expired).toBeGreaterThanOrEqual(1);
    const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, pending.id));
    expect(after.status).toBe('EXPIRED');
  });
});

describe('campaign country rule', () => {
  it('refuses a campaign that would span more than one country', async () => {
    // A country that shares the brand's currency, so the currency rule cannot be what refuses this:
    // two branches in the same money but different countries is the case the country rule exists for.
    await ctx.db.insert(schema.countries).values({ code: 'XX', nameAr: 'اختبار', nameEn: 'Testland', currency: 'EGP', campaignsEnabled: true });
    const [foreign] = await ctx.db
      .insert(schema.branches)
      .values({ brandId: seed.brandId, name: 'فرع خارجي', countryCode: 'XX', currency: 'EGP' })
      .returning({ id: schema.branches.id });
    try {
      const res = await request(ctx.http())
        .post('/v1/brand/campaigns')
        .set(brand())
        .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Two countries', startsOn: dayFrom(1), endsOn: dayFrom(21), branchIds: [seed.branchIds[0], foreign.id] });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('country');
    } finally {
      await ctx.db.delete(schema.branches).where(eq(schema.branches.id, foreign.id));
      await ctx.db.delete(schema.countries).where(eq(schema.countries.code, 'XX'));
    }
  });
});

describe('campaign platforms', () => {
  it('takes a platform from a coverage that no invited account of that platform explains', async () => {
    // SNAPCHAT is the point: the influencer invited below holds no SNAPCHAT account, so the platform can
    // reach the campaign only through a coverage. A derivation that read the accounts alone would miss it.
    const accounts = await ctx.db
      .select({ influencerId: schema.influencerAccounts.influencerId, platform: schema.influencerAccounts.platform })
      .from(schema.influencerAccounts);
    const withSnapchat = new Set(accounts.filter((row) => row.platform === 'SNAPCHAT').map((row) => row.influencerId));
    const visible = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.isVisible, true));
    const chosen = visible.find((row) => !withSnapchat.has(row.id));
    expect(chosen).toBeDefined();

    const campaign = await createCampaign({ name: 'Platforms from coverages' });
    await collectAsPlatform(campaign.body.id);
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [chosen!.id], branchId: seed.branchIds[0] });
    expect(invited.status).toBe(201);

    await ctx.db.insert(schema.coverages).values({
      invitationId: invited.body.invitations[0].id,
      platform: 'SNAPCHAT',
      format: 'POST',
      deliverableKey: 'SNAPCHAT-POST',
    });

    const list = await request(ctx.http()).get('/v1/brand/campaigns').set(brand());
    expect(list.status).toBe(200);
    const row = list.body.find((item: { id: string }) => item.id === campaign.body.id);
    expect(row.platforms).toContain('SNAPCHAT');
  });

  it('derives nothing for a campaign nobody has been invited to', async () => {
    const fresh = await createCampaign({ name: 'No people yet' });
    const list = await request(ctx.http()).get('/v1/brand/campaigns').set(brand());
    const row = list.body.find((item: { id: string }) => item.id === fresh.body.id);
    expect(row.platforms).toEqual([]);
  });
});

describe('campaign payment model', () => {
  // The model is set on the row because the create API does not take it yet: the wizard is the only
  // surface that will, and the invitation prefill has to be right before that surface exists.
  const setPayment = (campaignId: string, paymentModel: 'PER_INFLUENCER' | 'CAMPAIGN_TOTAL' | null, amount: number | null) =>
    ctx.db.update(schema.campaigns).set({ paymentModel, amountPerInfluencer: amount }).where(eq(schema.campaigns.id, campaignId));

  // In the campaign's own country: an invitation now carries her posted rate, so a person priced in
  // another currency is refused by name and would make these cases about the currency, not the model.
  const twoInfluencers = async () => {
    const rows = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.isVisible, true), eq(schema.influencers.countryCode, 'EG')))
      .limit(2);
    return rows.map((row) => row.id);
  };

  const pricedInfluencers = async (count: number) =>
    (
      await ctx.db
        .select({ id: schema.influencers.id })
        .from(schema.influencers)
        .where(
          and(
            eq(schema.influencers.isVisible, true),
            eq(schema.influencers.countryCode, 'EG'),
            eq(schema.influencers.rateCurrency, 'EGP'),
            isNotNull(schema.influencers.ratePerCampaignNet),
          ),
        )
        .limit(count)
    ).map((row) => row.id);

  it('takes an agreement on a fixed-amount campaign at the posted rate, above it, and below it', async () => {
    // The per-influencer amount is the influencer's own posted rate, not a ceiling: the two sides may agree
    // a higher or a lower number on a campaign. Nothing is compared against the rate at accrual, and a
    // campaign that has no budget is not refused for having no budget - which is what the admin lane hit
    // when accept answered SETTLEMENT_EXCEEDS_BUDGET with remaining 0 on a 2500 campaign.
    const atRate = await createCampaign({ name: 'Fixed amount at rate', budget: undefined, paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 2500 });
    const atRateId = atRate.body.id as string;
    await collectAsPlatform(atRateId);
    const atRateInvite = await request(ctx.http())
      .post(`/v1/brand/campaigns/${atRateId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(atRateInvite.body.invitations[0].offerNet).toBe(2500);
    const accepted = await request(ctx.http()).post(`/v1/influencer/invitations/${atRateInvite.body.invitations[0].id}/accept`).set(influencer());
    expect(accepted.status).toBe(201);
    const [settledAtRate] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, atRateInvite.body.invitations[0].id));
    expect(settledAtRate.amount).toBe(2500);

    // Above the posted rate: she asks for more, the brand agrees, and the higher number is what accrues.
    const above = await createCampaign({ name: 'Fixed amount above', budget: undefined, paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 1500 });
    const aboveId = above.body.id as string;
    await collectAsPlatform(aboveId);
    const aboveInvite = await request(ctx.http())
      .post(`/v1/brand/campaigns/${aboveId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    const aboveInvitationId = aboveInvite.body.invitations[0].id as string;
    expect((await request(ctx.http()).post(`/v1/influencer/invitations/${aboveInvitationId}/propose-price`).set(influencer()).send({ net: 4000 })).status).toBe(201);
    expect((await request(ctx.http()).post(`/v1/brand/campaigns/${aboveId}/invitations/${aboveInvitationId}/approve-price`).set(brand())).status).toBe(201);
    const [settledAbove] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, aboveInvitationId));
    expect(settledAbove.amount).toBe(4000);

    // Below the posted rate: the lower agreed number is the one that accrues.
    const below = await createCampaign({ name: 'Fixed amount below', budget: undefined, paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 3000 });
    const belowId = below.body.id as string;
    await collectAsPlatform(belowId);
    const belowInvite = await request(ctx.http())
      .post(`/v1/brand/campaigns/${belowId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    const belowInvitationId = belowInvite.body.invitations[0].id as string;
    expect((await request(ctx.http()).post(`/v1/influencer/invitations/${belowInvitationId}/propose-price`).set(influencer()).send({ net: 1000 })).status).toBe(201);
    expect((await request(ctx.http()).post(`/v1/brand/campaigns/${belowId}/invitations/${belowInvitationId}/approve-price`).set(brand())).status).toBe(201);
    const [settledBelow] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, belowInvitationId));
    expect(settledBelow.amount).toBe(1000);
  });

  it('still refuses an agreement above a campaign total', async () => {
    const total = await createCampaign({ name: 'Total ceiling', budget: 2000, paymentModel: 'CAMPAIGN_TOTAL' });
    const totalId = total.body.id as string;
    await collectAsPlatform(totalId);
    const totalInvite = await request(ctx.http())
      .post(`/v1/brand/campaigns/${totalId}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0], offerNet: 5000 });
    expect(totalInvite.status).toBe(201);
    const over = await request(ctx.http()).post(`/v1/influencer/invitations/${totalInvite.body.invitations[0].id}/accept`).set(influencer());
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('SETTLEMENT_EXCEEDS_BUDGET');
  });

  it('prefills every invitation with the campaign\'s fixed amount per influencer', async () => {
    const active = await createCampaign({ name: 'Fixed amount' });
    await collectAsPlatform(active.body.id);
    await setPayment(active.body.id, 'PER_INFLUENCER', 1500);
    const ids = await twoInfluencers();
    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: ids, branchId: seed.branchIds[0] });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(2);
    // Every invitation, not just the first: a prefill that ran once would leave the rest unpriced.
    expect(res.body.invitations.map((row: { offerNet: number | null }) => row.offerNet)).toEqual([1500, 1500]);
  });

  it('prices a campaign that pays a budget from her own posted rate', async () => {
    const active = await createCampaign({ name: 'Budget campaign' });
    await collectAsPlatform(active.body.id);
    await setPayment(active.body.id, 'CAMPAIGN_TOTAL', null);
    // People the seed already priced in the campaign's currency: this case is about where the number
    // comes from, and an UPDATE here would move their rows in the heap and change which influencer
    // "the first visible" one is for the cases after this one.
    const ids = await pricedInfluencers(2);
    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: ids, branchId: seed.branchIds[0] });
    expect(res.status).toBe(201);
    // A campaign-budget invite used to carry no amount at all, and the acceptance then accrued nothing:
    // she held a valid invitation that owed her nothing. A direct invite is the same agreement as a
    // queued one, so it carries the same price - the number on her card.
    const herRates = await ctx.db
      .select({ id: schema.influencers.id, rate: schema.influencers.ratePerCampaignNet })
      .from(schema.influencers)
      .where(inArray(schema.influencers.id, ids));
    const expected = new Map(herRates.map((row) => [row.id, row.rate]));
    expect(res.body.invitations.map((row: { influencerId: string; offerNet: number | null }) => [row.influencerId, row.offerNet])).toEqual(
      ids.map((id) => [id, expected.get(id)]),
    );
    for (const row of res.body.invitations as { offerNet: number | null }[]) expect(row.offerNet).not.toBeNull();
  });

  it('keeps an offer the caller named over the campaign\'s fixed amount', async () => {
    const active = await createCampaign({ name: 'Explicit offer' });
    await collectAsPlatform(active.body.id);
    await setPayment(active.body.id, 'PER_INFLUENCER', 1500);
    const [id] = await twoInfluencers();
    const res = await request(ctx.http())
      .post(`/v1/brand/campaigns/${active.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [id], branchId: seed.branchIds[0], offerNet: 900 });
    expect(res.status).toBe(201);
    expect(res.body.invitations[0].offerNet).toBe(900);
  });
});

describe('campaign wizard fields', () => {
  it('stores the types, the fixed amount and the gift the wizard collects', async () => {
    const res = await createCampaign({
      name: 'حملة الهدايا',
      budget: undefined,
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: 1500,
      types: ['BRANCH_VISIT', 'POST_SHARE'],
      gift: { giftName: 'حقيبة', description: 'حقيبة قماش', quantity: 20, price: 250 },
      branchIds: [seed.branchIds[0]],
    });
    expect(res.status).toBe(201);
    expect(res.body.paymentModel).toBe('PER_INFLUENCER');
    expect(res.body.amountPerInfluencer).toBe(1500);
    expect(res.body.budget).toBeNull();
    expect([...res.body.types].sort()).toEqual(['BRANCH_VISIT', 'POST_SHARE']);

    const types = await ctx.db.select().from(schema.campaignTypes).where(eq(schema.campaignTypes.campaignId, res.body.id));
    expect(types.map((row) => row.type).sort()).toEqual(['BRANCH_VISIT', 'POST_SHARE']);

    const [gift] = await ctx.db.select().from(schema.campaignGifts).where(eq(schema.campaignGifts.campaignId, res.body.id));
    expect(gift).toMatchObject({ giftName: 'حقيبة', quantity: 20, price: 250 });
    // The gift is priced in the campaign's own currency, read from its branches, not anything the caller sent.
    expect(gift.currency).toBe(res.body.currency);
  });

  it('refuses a fixed amount beside a budget, a fixed amount with no amount, and a type that is not one', async () => {
    const both = await createCampaign({ paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 1500 });
    expect(both.status).toBe(400);
    expect(JSON.stringify(both.body)).toContain('not a campaign budget');

    const missing = await createCampaign({ paymentModel: 'PER_INFLUENCER', budget: undefined });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body)).toContain('needs the amount');

    const wrongWay = await createCampaign({ paymentModel: 'CAMPAIGN_TOTAL', amountPerInfluencer: 1500 });
    expect(wrongWay.status).toBe(400);

    const unknownType = await createCampaign({ types: ['NOT_A_TYPE'] });
    expect(unknownType.status).toBe(400);
  });

  it('reads a campaign with no payment model from its budget', async () => {
    const withBudget = await createCampaign();
    expect(withBudget.body.paymentModel).toBe('CAMPAIGN_TOTAL');

    const noMoney = await createCampaign({ budget: undefined, gift: { giftName: 'هدية فقط' } });
    expect(noMoney.body.paymentModel).toBeNull();
    expect(noMoney.body.budget).toBeNull();
  });
});

describe('the queue a draft carries', () => {
  const visibleInfluencers = async (count: number) =>
    (await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(count)).map((row) => row.id);

  it('derives the branch for a one-branch campaign and keeps the selection off the invitation table', async () => {
    const created = await createCampaign({ branchIds: [seed.branchIds[0]] });
    expect(created.status).toBe(201);
    const [first, second] = await visibleInfluencers(2);

    const queued = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId: first }, { influencerId: second }] });
    expect(queued.status).toBe(200);
    expect(queued.body.count).toBe(2);
    // One branch on the campaign means the branch is derived, not asked for on the screen.
    expect(queued.body.items.every((row: any) => row.branchId === seed.branchIds[0])).toBe(true);

    // Nothing is invited while the campaign is a draft: the queue is not the invitation table.
    const invitations = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, created.body.id));
    expect(invitations).toHaveLength(0);
  });

  it('takes an answer while the campaign is collecting responses, on the routes a client calls', async () => {
    // This is the test whose absence let a deadlock reach production: a campaign submitted under the
    // settled order sends its invitations at submit, and acceptance used to require ACTIVE, which a
    // campaign only reaches after payment - which needs agreed prices - which needs an acceptance.
    // Nothing here writes to the database; every step is the route a client would call.
    const created = await createCampaign({ branchIds: [seed.branchIds[0]] });
    expect(created.status).toBe(201);
    const campaignId = created.body.id as string;
    const [influencerId] = await visibleInfluencers(1);
    // The offer is her own rate now, so she has to have one: the demo profiles do not, and an invitation with
    // no offer is refused by name rather than sent blank.
    await ctx.db
      .update(schema.influencers)
      .set({ hasRate: true, ratePerCampaignNet: 5_000, rateCurrency: 'EGP' })
      .where(eq(schema.influencers.id, influencerId));

    const queued = await request(ctx.http())
      .put(`/v1/brand/campaigns/${campaignId}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId }] });
    expect(queued.status).toBe(200);

    const submitted = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/status`)
      .set(brand())
      .send({ status: 'COLLECTING_RESPONSES' });
    expect(submitted.status).toBe(201);
    expect(submitted.body.status).toBe('COLLECTING_RESPONSES');

    const sent = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));
    expect(sent).toHaveLength(1);

    // The invitation is not only a row in a table: the influencer is told, or she cannot answer and the
    // campaign waits for a reply nobody knows to give. This is the wiring, not the emitter's own test.
    const [invited] = await ctx.db
      .select({ userId: schema.influencers.userId })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, influencerId));
    const told = await ctx.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.userId, invited.userId as string), eq(schema.notifications.subjectId, sent[0].id)));
    expect(told).toHaveLength(1);
    expect(told[0].category).toBe('invitations');
    expect(told[0].actionTarget).toBe(`/invitations/${sent[0].id}`);

    const accepted = await request(ctx.http()).post(`/v1/influencer/invitations/${sent[0].id}/accept`).set(influencer());
    expect(accepted.status).toBe(201);
    const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, sent[0].id));
    expect(after.status).toBe('COMPLETED');
  });

  it('draws the queued selection as the same card discovery draws', async () => {
    const created = await createCampaign({ branchIds: [seed.branchIds[0]] });
    expect(created.status).toBe(201);
    const [influencerId] = await visibleInfluencers(1);

    const queued = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId }] });
    expect(queued.status).toBe(200);
    // The picker draws a card, and a card needs more than a name: where she is, how big her channel is,
    // her band, her categories and her picture. The projection is discovery's own, so the same person
    // looks the same on both screens.
    const card = queued.body.items[0];
    expect(card.influencerId).toBe(influencerId);
    expect(typeof card.displayName).toBe('string');
    expect(typeof card.city).toBe('string');
    expect(typeof card.countryCode).toBe('string');
    expect(typeof card.followers).toBe('number');
    expect(Array.isArray(card.categories)).toBe(true);
    expect(card).toHaveProperty('avatarUrl');
    // The band is either a configured band or null when no band covers her count - never a guess.
    expect(card.band === null || typeof card.band.labelAr === 'string').toBe(true);
  });

  it('refuses a selection larger than the ceiling the invitation endpoint enforces', async () => {
    const created = await createCampaign({ branchIds: [seed.branchIds[0]] });
    expect(created.status).toBe(201);
    // The ceiling counts what the client sent, not distinct people: the schema refuses the request
    // before the service dedupes it, which is the point - the browser never posts 101 rows.
    const [influencerId] = await visibleInfluencers(1);
    const tooMany = Array.from({ length: 101 }, () => ({ influencerId }));

    const refused = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: tooMany });
    // 100 is the invitation endpoint's own ceiling, so a selection cannot be built that could not be
    // sent. 101 is refused at the schema, before any row is written.
    expect(refused.status).toBe(400);
    const rows = await ctx.db.select().from(schema.campaignInvitees).where(eq(schema.campaignInvitees.campaignId, created.body.id));
    expect(rows).toHaveLength(0);
  });

  it('refuses a multi-branch selection with no branch, then releases the queue when the campaign goes live', async () => {
    const created = await createCampaign({ branchIds: seed.branchIds.slice(0, 2) });
    expect(created.status).toBe(201);
    const [influencerId] = await visibleInfluencers(1);

    const unassigned = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId }] });
    expect(unassigned.status).toBe(400);
    expect(JSON.stringify(unassigned.body)).toContain('needs the branch');

    // An invitation now carries HER rate, so a person with no rate cannot be invited at all: the offer would be
    // nothing. The demo profiles have no rate set, so this one gets one before the queue is released.
    await ctx.db
      .update(schema.influencers)
      .set({ hasRate: true, ratePerCampaignNet: 5_000, rateCurrency: 'EGP' })
      .where(eq(schema.influencers.id, influencerId));

    const queued = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId, branchId: seed.branchIds[1] }] });
    expect(queued.status).toBe(200);

    const live = await activateAsPlatform(created.body.id);
    expect(live.status).toBe(201);

    const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, created.body.id));
    expect(invitation).toBeTruthy();
    expect(invitation.branchId).toBe(seed.branchIds[1]);

    const after = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}/invitees`).set(brand());
    expect(after.body.count).toBe(0);
  });

  it('refuses to release a queue into a campaign whose end date has passed', async () => {
    const created = await createCampaign({ startsOn: dayFrom(-340), endsOn: dayFrom(-310), branchIds: [seed.branchIds[0]] });
    expect(created.status).toBe(201);
    const [influencerId] = await visibleInfluencers(1);
    await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId }] });

    const live = await activateAsPlatform(created.body.id);
    expect(live.status).toBe(409);
    expect(JSON.stringify(live.body)).toContain('already over');
    const rows = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, created.body.id));
    expect(rows).toHaveLength(0);
  });
});

describe('accepting an invitation into a campaign that is not running', () => {
  // The agreement axis never looked at the campaign's state, so an invitation sitting on a paused
  // campaign could be accepted: she agreed to a visit the brand had stopped paying for.
  const setup = async (name: string) => {
    const created = await createCampaign({ name });
    const id = created.body.id as string;
    await collectAsPlatform(id);
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(invited.status).toBe(201);
    // A running campaign is reached the way a real one is: the answers close, the cost becomes final, the
    // campaign goes live. The invitation was sent while it was still collecting, which is the only window
    // that allows one.
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_PAYMENT' });
    await activateAsPlatform(id);
    return { campaignId: id, invitationId: invited.body.invitations[0].id as string };
  };

  it('refuses with 409 and names the campaign state, and the invitation stays pending', async () => {
    const { campaignId, invitationId } = await setup('Paused before accept');
    const paused = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/status`).set(brand()).send({ status: 'PAUSED' });
    expect(paused.body.status).toBe('PAUSED');

    const refused = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('CAMPAIGN_NOT_ACTIVE');
    expect(refused.body.campaignStatus).toBe('PAUSED');
    // The message is the code the screen maps, and it is not the credentials sentence.
    expect(String(refused.body.message)).toContain('not active');

    const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(row.status).toBe('PENDING');

    // The same invitation is acceptable once the campaign runs again: the refusal is the campaign's
    // state, not a dead invitation.
    const resumed = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/status`).set(brand()).send({ status: 'ACTIVE' });
    expect(resumed.body.status).toBe('ACTIVE');
    const accepted = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(accepted.status).toBe(201);
    expect(accepted.body.status).toBe('COMPLETED');
  });

  it('refuses a canceled campaign the same way', async () => {
    const { campaignId, invitationId } = await setup('Canceled before accept');
    const canceled = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/status`).set(brand()).send({ status: 'CANCELED' });
    expect(canceled.body.status).toBe('CANCELED');

    const refused = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(refused.status).toBe(409);
    expect(refused.body.campaignStatus).toBe('CANCELED');
  });

  /**
   * The screens have to say when the agreement happened, and a state cannot answer that: COMPLETED
   * stays true for months. The instant is written in the same transaction as the agreement, once, and
   * rows that completed before the column existed keep null rather than a guessed date.
   */
  it('records the instant the agreement was reached, and never moves it', async () => {
    const { invitationId } = await setup('Accepted at');
    const [before] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(before.acceptedAt).toBeNull();

    const accepted = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(accepted.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(row.acceptedAt).toBeInstanceOf(Date);
    const instant = row.acceptedAt!.getTime();

    // A second attempt is refused by the transition, and does not touch the recorded instant.
    const twice = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(twice.status).toBe(409);
    const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(after.acceptedAt!.getTime()).toBe(instant);
  });

  it('leaves an agreement from before the column with no instant at all', async () => {
    const [old] = await ctx.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(eq(schema.invitations.status, 'COMPLETED'));
    expect(old, 'the seed carries a completed invitation').toBeDefined();
    const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, old.id));
    // Not backfilled: a date invented for a row nobody recorded is a guess dressed as a record.
    expect(row.acceptedAt).toBeNull();
  });

  /**
   * The agreement, the settlement it creates and the thread it opens are one event. Committed apart, a
   * failure in the last of them leaves an accepted invitation whose pair has nowhere to talk, which is
   * the exact thing the thread exists to prevent.
   */
  it('rolls the acceptance back when the thread cannot be opened', async () => {
    const { invitationId } = await setup('Thread fails');
    const chat = ctx.app.get(ChatService);
    const spy = vi.spyOn(chat, 'ensureBrandInfluencerThread').mockRejectedValueOnce(new Error('the thread store is down'));
    const refused = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(refused.status).toBe(500);
    spy.mockRestore();

    const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(row.status).toBe('PENDING');
    expect(row.acceptedAt).toBeNull();
    const settlements = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, invitationId));
    expect(settlements).toHaveLength(0);

    // The same acceptance succeeds once the thread can be opened: the refusal left nothing behind.
    const accepted = await request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/accept`).set(influencer());
    expect(accepted.status).toBe(201);
  });
});

describe('launching a campaign whose start day has already begun', () => {
  it('refuses to go live, because no invitation to it could be sent', async () => {
    const campaign = await createCampaign({ name: 'Past start launch' });
    // A start of yesterday: the day has begun, so an invitation would expire on arrival.
    await ctx.db.update(schema.campaigns).set({ startsOn: dayFrom(-1) }).where(eq(schema.campaigns.id, campaign.body.id));
    const refused = await request(ctx.http())
      .post(`/v1/admin/campaigns/${campaign.body.id}/status`)
      .set(platform())
      .send({ status: 'ACTIVE' });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('CAMPAIGN_START_HAS_PASSED');

    const [row] = await ctx.db.select({ status: schema.campaigns.status }).from(schema.campaigns).where(eq(schema.campaigns.id, campaign.body.id));
    expect(row.status).toBe('DRAFT');
  });

  it('launches a campaign that starts today, even when today began in its own zone before UTC did', async () => {
    // The case that used to refuse itself between 22:00Z and midnight: today's first instant in Cairo is behind
    // the clock while today's date has not arrived in UTC. The start day has begun, which is allowed for a
    // launch - it is a day in the past that cannot go live.
    const campaign = await createCampaign({ name: 'Today start launch' });
    await ctx.db.update(schema.campaigns).set({ startsOn: dayFrom(0) }).where(eq(schema.campaigns.id, campaign.body.id));
    const launched = await request(ctx.http())
      .post(`/v1/admin/campaigns/${campaign.body.id}/status`)
      .set(platform())
      .send({ status: 'ACTIVE' });
    expect(launched.status, JSON.stringify(launched.body)).toBe(201);
    expect(launched.body.status).toBe('ACTIVE');
  });

  it('still launches a campaign whose start day is ahead', async () => {
    const campaign = await createCampaign({ name: 'Future start launch', startsOn: dayFrom(10) });
    const launched = await request(ctx.http())
      .post(`/v1/admin/campaigns/${campaign.body.id}/status`)
      .set(platform())
      .send({ status: 'ACTIVE' });
    expect(launched.status).toBe(201);
    expect(launched.body.status).toBe('ACTIVE');
  });
});

describe('an influencer id that cannot be invited', () => {
  it('says unknown for an id that names nobody, and names the id', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة معرّف غلط', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    const ghost = 'fdfd5f03-5eef-409f-881b-f303ed9cb93a';
    const res = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId: ghost }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INFLUENCERS_UNKNOWN');
    expect(res.body.message).toContain(ghost);
  });

  it('says not available for a person who exists but is hidden, which is a different answer', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة معرّف مخفي', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    // Hidden on purpose: the seed has no hidden influencer, and this test is about the answer a hidden
    // one gets rather than about how it got that way.
    const [visible] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.isVisible, true))
      .limit(1);
    await ctx.db.update(schema.influencers).set({ isVisible: false }).where(eq(schema.influencers.id, visible.id));
    const hidden = visible;
    const res = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId: hidden.id }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INFLUENCERS_NOT_AVAILABLE');
    expect(res.body.message).toContain(hidden.id);
  });
});

describe('an influencer who works in another country', () => {
  it('is refused on a campaign in a country she does not work in', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة بلد تاني', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    // Someone who works in another country: the seed is Egyptian, so she is moved for this test.
    const [abroad] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.isVisible, true))
      .limit(1);
    await ctx.db.update(schema.influencers).set({ countryCode: 'SA' }).where(eq(schema.influencers.id, abroad.id));

    const res = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId: abroad.id, branchId: seed.branchIds[0] }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INFLUENCERS_WRONG_COUNTRY');
    expect(res.body.countryCode).toBe('EG');
    expect(res.body.message).toContain(abroad.id);
  });

  it('is not refused when her country is unknown, because unknown is not wrong', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة بلا بلد', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    const [person] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.isVisible, true))
      .limit(1);
    await ctx.db.update(schema.influencers).set({ countryCode: null }).where(eq(schema.influencers.id, person.id));
    const res = await request(ctx.http())
      .put(`/v1/brand/campaigns/${created.body.id}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId: person.id, branchId: seed.branchIds[0] }] });
    expect(res.status).toBe(200);
  });
});
