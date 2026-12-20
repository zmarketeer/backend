import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { todayInOperatingZone } from '../src/common/local-day.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The campaign's last day for accepting an invitation is a calendar day in the operating zone.
 *
 * The deadline is stored as a date, and the refusal used to read today from the UTC day. Between midnight and
 * two in the morning in Cairo the UTC day is still yesterday, so a deadline that had already gone read as
 * today and the answer went through. The clock here is pinned at 23:30Z - half past one in the morning in
 * Cairo, still the 19th in UTC - which is the hour where the two answers disagree. Put the UTC day back in the
 * refusal and the first case fails.
 */
let ctx: TestCtx;
let campaigns: CampaignsService;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
  campaigns = ctx.app.get(CampaignsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

afterEach(() => {
  vi.useRealTimers();
});

/** One of the seed's unanswered invitations, with its campaign's deadline set to the given day. */
async function pendingInvitationWithDeadline(deadline: string, opts: { live?: boolean } = {}) {
  // The deadline guard is read before the campaign state, so a refusal can be proved on any unanswered
  // invitation. The accepting case has to reach past the state check, so it asks for a live campaign.
  const where = opts.live
    ? and(eq(schema.invitations.status, 'PENDING'), inArray(schema.campaigns.status, ['COLLECTING_RESPONSES', 'ACTIVE']))
    : eq(schema.invitations.status, 'PENDING');
  const [row] = await ctx.db
    .select({ id: schema.invitations.id, campaignId: schema.invitations.campaignId })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(where)
    .limit(1);
  if (!row) throw new Error('the seed left no pending invitation');
  await ctx.db.update(schema.campaigns).set({ invitationDeadline: deadline }).where(eq(schema.campaigns.id, row.campaignId));
  return row;
}

/** The two clocks, stated: the operating day is the 20th while UTC is still the 19th. */
function pinTheHourWhereTheDaysDisagree() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T23:30:00Z'));
  expect(todayInOperatingZone()).toBe('2026-12-20');
  expect(new Date().toISOString().slice(0, 10)).toBe('2026-12-19');
}

describe('answering an invitation on the day its campaign stops taking answers', () => {
  it('refuses an answer on the day after the deadline, even while the UTC day is still the deadline', async () => {
    pinTheHourWhereTheDaysDisagree();
    // The 19th is over in Cairo, so a campaign that stopped taking answers on the 19th has stopped.
    const pending = await pendingInvitationWithDeadline('2026-12-19');
    await expect(campaigns.acceptInvitation(pending.id)).rejects.toMatchObject({
      response: { code: 'INVITATION_DEADLINE_PASSED' },
    });
    // The row did not move: a refused answer leaves the invitation unanswered.
    const [after] = await ctx.db.select({ status: schema.invitations.status }).from(schema.invitations).where(eq(schema.invitations.id, pending.id));
    expect(after.status).toBe('PENDING');
  });

  it('accepts an answer on the deadline day itself', async () => {
    pinTheHourWhereTheDaysDisagree();
    // The 20th is today in Cairo, so the campaign is still taking answers - the same hour must not refuse this.
    const pending = await pendingInvitationWithDeadline('2026-12-20', { live: true });
    const accepted = await campaigns.acceptInvitation(pending.id);
    expect(['COMPLETED', 'ACCEPTED']).toContain(accepted!.status);
    const [after] = await ctx.db.select({ status: schema.invitations.status }).from(schema.invitations).where(eq(schema.invitations.id, pending.id));
    expect(['COMPLETED', 'ACCEPTED']).toContain(after.status);
  });

  it('refuses once the day has passed outside the night window too, so the rule is the day and not the hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Midday in Cairo on the 20th: both clocks agree, and the answer is refused for the same reason.
    vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));
    const pending = await pendingInvitationWithDeadline('2026-12-19');
    await expect(campaigns.acceptInvitation(pending.id)).rejects.toMatchObject({
      response: { code: 'INVITATION_DEADLINE_PASSED' },
    });
  });
});
