import request from 'supertest';
import { createSeededTestApp, headers, login, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { instantInZone } from '../src/common/local-day.js';

/**
 * The picker a brand reads when it invites somebody is the branch's next week of visit windows. A
 * brand that invites at 10am for the same afternoon is the ordinary case, so today belongs in that
 * week; a window that has already opened does not, because nobody can plan a visit into a slot that
 * has started. Both halves are read off the branch's own clock, so the day and the hour are the
 * branch's, not the server's.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 120000);
afterAll(async () => {
  await ctx.close();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The seeded branches keep visits at 16:00-19:00 every day but Friday, so a Thursday afternoon is
 *  a window that exists and a Friday afternoon is a day the branch is closed. */
const at = (hour: number, minute = 0) => instantInZone({ countryCode: 'EG', daysFromNow: 0, hour, minute, now: new Date('2026-12-10T00:00:00Z') });

/** A campaign of this brand with one invitation, so the detail below is the picker a brand sees. */
async function invitationFor(): Promise<string> {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Today availability campaign', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  await request(ctx.http()).post(`/v1/admin/campaigns/${created.body.id}/status`).set(platform()).send({ status: 'COLLECTING_RESPONSES' });
  const invited = await request(ctx.http())
    .post(`/v1/brand/campaigns/${created.body.id}/invitations`)
    .set(brand())
    .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
  expect(invited.status).toBe(201);
  return invited.body.invitations[0].id;
}

async function availability(now: Date) {
  const id = await invitationFor();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  // The access token is minted against the clock, so a session read at another hour is a fresh sign-in
  // rather than the one the seed took before the clock moved.
  const token = (await login(ctx, 'influencer1@example.com')).accessToken;
  const res = await request(ctx.http()).get(`/v1/influencer/invitations/${id}`).set({ Authorization: `Bearer ${token}` });
  expect(res.status).toBe(200);
  return res.body.visitAvailability as { date: string; dayOfWeek: number; startsAt: string; endsAt: string; remaining: number }[];
}

describe('visit availability over the next week', () => {
  it('offers today, not only tomorrow onwards', async () => {
    const rows = await availability(at(10));
    // Thursday the 10th at 10:00 leaves the 16:00 window four hours away, and the branch is open.
    expect(rows.map((r) => `${r.date} ${r.startsAt}`)).toEqual([
      '2026-12-10 16:00',
      '2026-12-12 16:00',
      '2026-12-13 16:00',
      '2026-12-14 16:00',
      '2026-12-15 16:00',
      '2026-12-16 16:00',
      '2026-12-17 16:00',
    ]);
    // Friday the 11th is a closed day, so it is absent because the branch has no window, not because
    // the picker skipped it.
    expect(rows.some((r) => r.date === '2026-12-11')).toBe(false);
  });

  it('offers a window that is about to open and drops it once it has started', async () => {
    const before = await availability(at(15, 59));
    expect(before.map((r) => r.date)).toContain('2026-12-10');

    vi.useRealTimers();
    const after = await availability(at(16, 0));
    expect(after.map((r) => r.date)).not.toContain('2026-12-10');
    // The rest of the week is untouched: the fix changes today only.
    expect(after.map((r) => r.date)).toEqual(['2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']);
  });

  it('drops every window of today once the last one has started', async () => {
    const rows = await availability(at(19, 30));
    expect(rows.map((r) => r.date)).not.toContain('2026-12-10');
    expect(rows.length).toBeGreaterThan(0);
  });
});
