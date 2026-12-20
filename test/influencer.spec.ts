import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { todayInOperatingZone } from '../src/common/local-day.js';

/**
 * What an influencer's own screens read: her linked accounts, and the deadline her invitation list draws.
 *
 * Two files, each booting the application and seeding its own database for a handful of cases about the same
 * person's view. They are one file with one application now. The clock the deadline case pins is restored after
 * every test, so the accounts cases that follow run on the real clock exactly as they did in their own file.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const influencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});
afterEach(() => {
  vi.useRealTimers();
});

const myAccounts = () => request(ctx.http()).get('/v1/influencer/me/accounts').set(influencer());
const link = (body: Record<string, unknown>) => request(ctx.http()).post('/v1/influencer/me/accounts').set(influencer()).send(body);
const search = () => request(ctx.http()).post('/v1/brand/influencers/search').set(brand()).send({ pageSize: 100 });
const cardOf = async (id: string) => (await search()).body.items.find((row: any) => row.id === id);

describe('the influencer linked-accounts screen', () => {
  it('reads every account with its figures and a 15-point series', async () => {
    const res = await myAccounts();
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    for (const account of res.body) {
      expect(typeof account.platform).toBe('string');
      expect(typeof account.handle).toBe('string');
      expect(Array.isArray(account.formats)).toBe(true);
      expect(typeof account.followers).toBe('number');
      // The seed writes 15 daily readings per account and a growth trend, so the series is full and
      // the delta is that trend, not zero.
      expect(account.series).toHaveLength(15);
      expect(account.series[14].day > account.series[0].day).toBe(true);
      expect(account.delta).toBe(account.series[14].followers - account.series[0].followers);
      expect(account.delta).toBeGreaterThan(0);
      // The platform's own last reading, not an average this code invented.
      expect(account.avgViews).toBeGreaterThan(0);
      // Seeded accounts were never scored as accounts, and the field that used to carry a rating is
      // gone with the profile score it echoed.
      expect(account.credibilityRating).toBeUndefined();
      expect(account.status).toBe('VERIFIED');
    }
  });

  it('links a handle into a pending row that her own screen can see', async () => {
    const created = await link({ platform: 'TIKTOK', handle: '  @newchannel  ' });
    expect(created.status).toBe(201);
    expect(created.body.handle).toBe('newchannel');
    expect(created.body.status).toBe('PENDING');

    const mine = await myAccounts();
    const row = mine.body.find((a: any) => a.id === created.body.id);
    expect(row).toBeDefined();
    // A row nobody has read yet has no readings: empty series, null delta, null views.
    expect(row.series).toEqual([]);
    expect(row.delta).toBeNull();
    expect(row.avgViews).toBeNull();
    expect(row.credibilityRating).toBeUndefined();
    expect(row.followers).toBe(0);
  });

  it('refuses a handle that is already linked, whatever case and @ it arrives with', async () => {
    const again = await link({ platform: 'TIKTOK', handle: '@NewChannel' });
    expect(again.status).toBe(409);
    const mine = await myAccounts();
    expect(mine.body.filter((a: any) => a.platform === 'TIKTOK' && a.handle.toLowerCase() === 'newchannel')).toHaveLength(1);
  });

  it('keeps a pending account out of every brand-facing read until it is verified', async () => {
    const [pending] = await ctx.db
      .select()
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.handle, 'newchannel'));
    // A pending row that would win every card figure if it were read: the largest follower count and
    // a picture of its own.
    await ctx.db
      .update(schema.influencerAccounts)
      .set({ followers: 9_000_000, engagementRate: 42.5, avatarUrl: 'https://example.com/pending.jpg' })
      .where(eq(schema.influencerAccounts.id, pending.id));

    const before = await cardOf(seed.influencerProfileId);
    expect(before.followers).toBeLessThan(9_000_000);
    expect(before.avatarUrl).not.toBe('https://example.com/pending.jpg');

    const detailBefore = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(detailBefore.body.accounts.map((a: any) => a.id)).not.toContain(pending.id);
    expect(detailBefore.body.charts.map((c: any) => c.accountId)).not.toContain(pending.id);
    const channelsBefore = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}/channels`).set(brand());
    expect(channelsBefore.body.map((c: any) => c.accountId)).not.toContain(pending.id);

    // Verified, the same row is what the brand reads. This is the half that proves the filter above is
    // what held it back, rather than the figures never having been written.
    await ctx.db.update(schema.influencerAccounts).set({ status: 'VERIFIED' }).where(eq(schema.influencerAccounts.id, pending.id));
    const after = await cardOf(seed.influencerProfileId);
    expect(after.followers).toBe(9_000_000);
    expect(after.avatarUrl).toBe('https://example.com/pending.jpg');
    const detailAfter = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(detailAfter.body.accounts.map((a: any) => a.id)).toContain(pending.id);
  });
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
