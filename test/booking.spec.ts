import { eq } from 'drizzle-orm';
import { ConflictException } from '@nestjs/common';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { instantInZone, zonedVisitSlot } from '../src/common/local-day.js';

let ctx: TestCtx;
let bookings: CampaignsService;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
  bookings = ctx.app.get(CampaignsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

const hhmmOf = (time: string) => time.slice(0, 5);

const minusHour = (time: string) => {
  const [hour, minute] = hhmmOf(time).split(':').map(Number);
  const total = (hour * 60 + minute - 60 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

/** A branch the seed gave two invitations and at least one visit window. */
async function setup() {
  const branches = await ctx.db.select().from(schema.branches);
  const windows = await ctx.db.select().from(schema.visitWindows);
  const invitations = await ctx.db.select().from(schema.invitations);
  const branch = branches.find(
    (row) => windows.some((w) => w.branchId === row.id) && invitations.filter((i) => i.branchId === row.id).length >= 2,
  );
  if (!branch) throw new Error('the seed left no branch with two invitations and a visit window');
  const mine = windows.filter((w) => w.branchId === branch.id);
  return { branchId: branch.id, country: branch.countryCode, window: mine[0], windows: mine };
}

/**
 * The instant a wall-clock time falls on that weekday in the branch's country. It looks two weeks
 * ahead first, so a test booking never lands on the day a seeded visit already holds.
 */
function instant(country: string, dayOfWeek: number, hhmm: string): Date {
  const [hour, minute] = hhmm.split(':').map(Number);
  const offsets = [9, 10, 11, 12, 13, 14, 15, 16, -1, -2, -3, -4, -5, -6];
  for (const offset of offsets) {
    const at = instantInZone({ countryCode: country, daysFromNow: offset, hour, minute });
    if (zonedVisitSlot(country, at).dayOfWeek === dayOfWeek) return at;
  }
  throw new Error(`no day ${dayOfWeek} in the next two weeks`);
}

/** Puts one of the branch's invitations back to a bookable state, so each case starts from the same place. */
async function openInvitation(branchId: string, index = 0): Promise<string> {
  const rows = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.branchId, branchId));
  const row = rows[index];
  await ctx.db
    .update(schema.invitations)
    .set({ status: 'COMPLETED', executionStatus: 'NOT_BOOKED', visitAt: null })
    .where(eq(schema.invitations.id, row.id));
  return row.id;
}

describe('booking a visit', () => {
  it("books a visit at the window's own start", async () => {
    const { branchId, country, window } = await setup();
    await ctx.db.update(schema.visitWindows).set({ maxVisitors: 10 }).where(eq(schema.visitWindows.id, window.id));
    const invitationId = await openInvitation(branchId);
    const booked = await bookings.bookVisit(invitationId, instant(country, window.dayOfWeek, hhmmOf(window.startsAt)));
    expect(booked.executionStatus).toBe('BOOKED');
  });

  it('refuses a visit before the window opens, and one at the moment it closes', async () => {
    const { branchId, country, window } = await setup();
    await ctx.db.update(schema.visitWindows).set({ maxVisitors: 10 }).where(eq(schema.visitWindows.id, window.id));
    const invitationId = await openInvitation(branchId);
    await expect(
      bookings.bookVisit(invitationId, instant(country, window.dayOfWeek, minusHour(window.startsAt))),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      bookings.bookVisit(invitationId, instant(country, window.dayOfWeek, hhmmOf(window.endsAt))),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses a visit on a day the branch publishes no window for', async () => {
    const { branchId, country, windows } = await setup();
    const open = new Set(windows.map((w) => w.dayOfWeek));
    const closed = [0, 1, 2, 3, 4, 5, 6].find((day) => !open.has(day));
    expect(closed, 'every day of the week has a window, so this case cannot be shown').toBeDefined();
    const invitationId = await openInvitation(branchId);
    await expect(bookings.bookVisit(invitationId, instant(country, closed as number, '17:00'))).rejects.toThrow(/لم ينشر المعلن مواعيد الزيارة/);
  });

  it('counts a visit at the window start against capacity, so the next one is refused', async () => {
    const { branchId, country, window } = await setup();
    await ctx.db.update(schema.visitWindows).set({ maxVisitors: 1 }).where(eq(schema.visitWindows.id, window.id));
    const at = instant(country, window.dayOfWeek, hhmmOf(window.startsAt));
    const firstId = await openInvitation(branchId, 0);
    const secondId = await openInvitation(branchId, 1);
    const first = await bookings.bookVisit(firstId, at);
    expect(first.executionStatus).toBe('BOOKED');
    await expect(bookings.bookVisit(secondId, at)).rejects.toThrow(/fully booked/);
  });
});
