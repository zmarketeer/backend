import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { todayInOperatingZone } from '../src/common/local-day.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Her invitation list reads the campaign's deadline day in the operating zone.
 *
 * The list flips a pending invitation to EXPIRED when the campaign's `invitationDeadline` - a date in the
 * operating zone's calendar - has gone. It compared that date against the UTC day, so between midnight and two
 * in the morning in Cairo her list kept saying PENDING for an offer whose campaign had already stopped taking
 * answers. The clock here is pinned at 23:30Z: half past one in Cairo, still the 19th in UTC.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

afterEach(() => {
  vi.useRealTimers();
});

function pinTheHourWhereTheDaysDisagree() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T23:30:00Z'));
  expect(todayInOperatingZone()).toBe('2026-12-20');
  expect(new Date().toISOString().slice(0, 10)).toBe('2026-12-19');
}

/** An unanswered invitation of her own on a live campaign, with that campaign's deadline set to the given day. */
async function herPendingInvitationEnding(deadline: string) {
  // A live campaign of her own brand, created here: an invitation is unique per campaign and person, so this
  // owns its row rather than borrowing one the seed already filled.
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `deadline-day-${Math.random().toString(36).slice(2, 8)}`,
      currency: 'EGP',
      budget: 100_000,
      status: 'ACTIVE',
      startsOn: '2026-12-01',
      endsOn: '2026-12-31',
    })
    .returning({ id: schema.campaigns.id });
  await ctx.db.update(schema.campaigns).set({ invitationDeadline: deadline }).where(eq(schema.campaigns.id, campaign.id));
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({
      campaignId: campaign.id,
      influencerId: seed.influencerProfileId,
      status: 'PENDING',
      offerNet: 5_000,
      executionStatus: 'NOT_BOOKED',
    })
    .returning({ id: schema.invitations.id });
  return invitation.id;
}

/** The status her own list draws for one invitation. */
async function statusOnHerList(invitationId: string): Promise<string> {
  const res = await request(ctx.http()).get('/v1/influencer/invitations').set({ Authorization: `Bearer ${seed.influencerToken}` });
  expect(res.status).toBe(200);
  const row = res.body.find((item: { id: string }) => item.id === invitationId);
  if (!row) throw new Error('her list did not draw the invitation this test created');
  return row.status;
}

describe('the deadline her invitation list draws', () => {
  it('is expired on the day after the campaign stopped taking answers, even while the UTC day is still that day', async () => {
    pinTheHourWhereTheDaysDisagree();
    const invitationId = await herPendingInvitationEnding('2026-12-19');
    // The 19th is over in Cairo, so the campaign that stopped on the 19th has stopped, and her list says so.
    expect(await statusOnHerList(invitationId)).toBe('EXPIRED');
  });

  it('stays pending on the deadline day itself, so the same hour does not expire a live offer', async () => {
    pinTheHourWhereTheDaysDisagree();
    const invitationId = await herPendingInvitationEnding('2026-12-20');
    // The 20th is today in Cairo: the campaign is still taking answers at half past one in the morning.
    expect(await statusOnHerList(invitationId)).toBe('PENDING');
  });
});
