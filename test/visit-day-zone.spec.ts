import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { isVisitToday, todayInOperatingZone } from '../src/common/local-day.js';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';
import type { BrandContext } from '../src/common/auth.types.js';

/**
 * A check-in asks the branch's own clock what day it is, because that is the clock the booking was made on.
 *
 * The slot is written on the branch's wall by zonedVisitSlot - a booking is the local day and local time a person
 * reads there - and check-in compared it against the server's UTC day. Two hours of every Cairo night and three
 * of every Riyadh night, that refuses a visit that is today and accepts one that was yesterday. The clock is
 * pinned rather than faked with the real hour, so the cases state their own time.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
  campaigns = ctx.app.get(CampaignsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

afterEach(() => {
  vi.useRealTimers();
});

const brandWide = (brandId: string): BrandContext => ({ brandId, role: 'ORG_OWNER' as never, branchIds: [] });

function at(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

/** A branch of this brand in the given country, so the slot and the check-in share one clock. */
async function branchIn(countryCode: string) {
  const [branch] = await ctx.db
    .select({ id: schema.branches.id })
    .from(schema.branches)
    .where(eq(schema.branches.brandId, seed.brandId))
    .limit(1);
  if (!branch) throw new Error('the seed left no branch');
  await ctx.db.update(schema.branches).set({ countryCode }).where(eq(schema.branches.id, branch.id));
  return branch.id;
}

/** A booked visit at that branch, ready to be scanned. */
async function bookedVisit(branchId: string | null, visitAt: Date) {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `visit-day-${Math.random().toString(36).slice(2, 8)}`,
      currency: 'EGP',
      budget: 50_000,
      status: 'ACTIVE',
      startsOn: '2026-12-01',
      endsOn: '2026-12-31',
    })
    .returning({ id: schema.campaigns.id });
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({
      campaignId: campaign.id,
      influencerId: seed.influencerProfileId,
      branchId,
      status: 'ACCEPTED',
      executionStatus: 'BOOKED',
      offerNet: 5_000,
      visitAt,
      qrToken: `visit-day-${Math.random().toString(36).slice(2, 12)}`,
    })
    .returning({ id: schema.invitations.id, qrToken: schema.invitations.qrToken });
  return invitation;
}

describe('a check-in on the branch clock', () => {
  it('accepts a Riyadh visit booked at half past midnight, scanned at ten the same morning', async () => {
    // The scenario that made this a decision: 00:30 in Riyadh on the 20th is 21:30Z on the 19th, and 10:00 in
    // Riyadh on the 20th is 07:00Z - still the 19th's slot in UTC, and in Cairo the visit's own day reads as the
    // 19th too. On the branch's clock both sides are the 20th, which is the day the person is standing in.
    const branchId = await branchIn('SA');
    const visit = await bookedVisit(branchId, new Date('2026-12-19T21:30:00Z'));
    at('2026-12-20T07:00:00Z');
    const checked = await campaigns.checkIn(brandWide(seed.brandId), visit.qrToken!, branchId);
    expect(checked.executionStatus).toBe('CHECKED_IN');
  });

  it('accepts a Cairo visit booked just after midnight, scanned later the same day', async () => {
    // The same hour in Cairo: booked 00:30 on the 20th (22:30Z on the 19th), scanned 10:00 on the 20th. Read in
    // UTC the visit is the 19th and today is the 20th, so this used to be refused for the whole of its own day.
    const branchId = await branchIn('EG');
    const visit = await bookedVisit(branchId, new Date('2026-12-19T22:30:00Z'));
    at('2026-12-20T08:00:00Z');
    const checked = await campaigns.checkIn(brandWide(seed.brandId), visit.qrToken!, branchId);
    expect(checked.executionStatus).toBe('CHECKED_IN');
  });

  it('refuses yesterday evening\'s visit scanned just after midnight', async () => {
    // Booked 23:30 on the 19th in Cairo (21:30Z), scanned at 00:15 on the 20th (22:15Z): both UTC days are the
    // 19th, which used to let it through. It is yesterday's visit, and the branch clock says so.
    const branchId = await branchIn('EG');
    const visit = await bookedVisit(branchId, new Date('2026-12-19T21:30:00Z'));
    at('2026-12-19T22:15:00Z');
    await expect(campaigns.checkIn(brandWide(seed.brandId), visit.qrToken!, branchId)).rejects.toThrow('not booked for today');
    const [still] = await ctx.db
      .select({ executionStatus: schema.invitations.executionStatus })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, visit.id));
    expect(still.executionStatus).toBe('BOOKED');
  });

  it('reads an invitation with no branch on the platform operating zone, not on UTC', async () => {
    // A visit with no branch named has no country to read, and a missing field must not become a third clock:
    // it falls back to the operating zone, which at this hour is already the 20th.
    at('2026-12-20T08:00:00Z');
    expect(todayInOperatingZone()).toBe('2026-12-20');
    expect(isVisitToday(null, new Date('2026-12-19T22:30:00Z'))).toBe(true);
    const visit = await bookedVisit(null, new Date('2026-12-19T22:30:00Z'));
    const checked = await campaigns.checkIn(brandWide(seed.brandId), visit.qrToken!);
    expect(checked.executionStatus).toBe('CHECKED_IN');
  });
});
