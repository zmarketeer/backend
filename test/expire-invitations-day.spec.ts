import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { expireInvitations } from '../src/worker/handlers.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The invitation sweep reads the campaign's deadline day in the operating zone.
 *
 * `expireInvitations` compares a campaign's `invitationDeadline` - a date in the operating zone's calendar -
 * against today, and it used to read today from the UTC day. Between midnight and two in the morning in Cairo
 * the UTC day is still yesterday, so a campaign that stopped taking answers yesterday kept its pending
 * invitations alive for those two hours. The sweep takes its clock as an argument, so the hour is stated
 * rather than faked: 23:30Z on the 19th is half past one in the morning on the 20th in Cairo.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

const AT_HALF_PAST_ONE_IN_CAIRO = new Date('2026-12-19T23:30:00Z');

/** An unanswered invitation on a campaign whose deadline is set to the given day. */
async function pendingOnCampaignEnding(deadline: string) {
  const [row] = await ctx.db
    .select({ id: schema.invitations.id, campaignId: schema.invitations.campaignId })
    .from(schema.invitations)
    .where(eq(schema.invitations.status, 'PENDING'))
    .limit(1);
  if (!row) throw new Error('the seed left no pending invitation');
  await ctx.db.update(schema.campaigns).set({ invitationDeadline: deadline }).where(eq(schema.campaigns.id, row.campaignId));
  return row;
}

const statusOf = async (id: string) =>
  (await ctx.db.select({ status: schema.invitations.status }).from(schema.invitations).where(eq(schema.invitations.id, id)))[0]!.status;

describe('the sweep that expires unanswered invitations', () => {
  it('expires one on the day after its campaign stopped taking answers, even while the UTC day is still that day', async () => {
    const pending = await pendingOnCampaignEnding('2026-12-19');
    await expireInvitations(ctx.db, AT_HALF_PAST_ONE_IN_CAIRO);
    // The 19th is over in Cairo, so the campaign that stopped on the 19th has stopped.
    expect(await statusOf(pending.id)).toBe('EXPIRED');
  });

  it('leaves one alone on the deadline day itself', async () => {
    const pending = await pendingOnCampaignEnding('2026-12-20');
    await expireInvitations(ctx.db, AT_HALF_PAST_ONE_IN_CAIRO);
    // The 20th is today in Cairo: the campaign is still taking answers at half past one in the morning.
    expect(await statusOf(pending.id)).toBe('PENDING');
  });

  it('expires it once the deadline is behind both clocks, so the rule is the day and not the hour', async () => {
    const pending = await pendingOnCampaignEnding('2026-12-19');
    await expireInvitations(ctx.db, new Date('2026-12-20T10:00:00Z'));
    expect(await statusOf(pending.id)).toBe('EXPIRED');
  });
});
