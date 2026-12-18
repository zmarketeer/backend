import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, inArray } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { instantInZone, zonedVisitSlot } from '../src/common/local-day.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let branchId: string;
let countryCode: string;
let dateKey: string;
let dayOfWeek: number;
let invitationIds: string[];

const put = (rows: { dayOfWeek: number; startsAt: string; endsAt: string; maxVisitors: number }[]) =>
  request(ctx.http())
    .put(`/v1/brand/branches/${branchId}/visit-windows`)
    .set(headers(seed.ownerToken, seed.brandId))
    .send(rows);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
  branchId = seed.branchIds[0];
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, branchId));
  countryCode = branch.countryCode;
  // A date inside the picker's horizon, at a local hour inside the window, in the branch's own zone,
  // so the guard, the booking rule and the picker all agree on which date this is.
  const at = instantInZone({ countryCode, daysFromNow: 3, hour: 17 });
  const slot = zonedVisitSlot(countryCode, at);
  dateKey = slot.dateKey;
  dayOfWeek = slot.dayOfWeek;

  // The seed has its own visits on this branch; clear them so this case is about these two bookings.
  await ctx.db.update(schema.invitations).set({ visitAt: null }).where(eq(schema.invitations.branchId, branchId));
  const invitations = await ctx.db.select({ id: schema.invitations.id }).from(schema.invitations).limit(2);
  invitationIds = invitations.map((row) => row.id);
  await ctx.db
    .update(schema.invitations)
    .set({ branchId, visitAt: at, status: 'VISIT_BOOKED', executionStatus: 'BOOKED' })
    .where(inArray(schema.invitations.id, invitationIds));
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('editing the windows a branch has bookings in', () => {
  it('refuses a capacity below the bookings already seated in that date', async () => {
    const res = await put([{ dayOfWeek, startsAt: '16:00', endsAt: '19:00', maxVisitors: 1 }]);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain(dateKey);
    expect(res.body.message).toContain('2');
  });

  it('refuses to drop the window that covers a seated booking', async () => {
    const other = (dayOfWeek + 2) % 7;
    const res = await put([{ dayOfWeek: other, startsAt: '16:00', endsAt: '19:00', maxVisitors: 5 }]);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain(dateKey);
  });

  it('accepts a capacity that holds what is already booked', async () => {
    const res = await put([{ dayOfWeek, startsAt: '16:00', endsAt: '19:00', maxVisitors: 2 }]);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].maxVisitors).toBe(2);
  });
});
