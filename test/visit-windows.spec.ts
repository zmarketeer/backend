import request from 'supertest';
import { and, eq, gte, inArray } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const branchId = () => seed.branchIds[0];
const url = () => `/v1/brand/branches/${branchId()}/visit-windows`;

// The capacity guard refuses to replace a branch's windows when a future seated booking would be left
// outside the new set. This spec is about the windows table, not bookings, so it releases the branch's
// future seated bookings before each case instead of depending on what the seed left behind.
const releaseSeated = async () => {
  await ctx.db
    .update(schema.invitations)
    .set({ visitAt: null })
    .where(
      and(
        eq(schema.invitations.branchId, branchId()),
        gte(schema.invitations.visitAt, new Date()),
        inArray(schema.invitations.status, [
          'VISIT_BOOKED',
          'CHECKED_IN',
          'CONTENT_SUBMITTED',
          'PUBLISHED',
          'COMPLETED',
        ]),
      ),
    );
};

beforeEach(async () => {
  await releaseSeated();
}, 60000);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('visit windows', () => {
  it('starts empty and stores several windows on the same day with their own capacity', async () => {
    // The demo seed now ships visit windows for every branch, so a branch that starts with none is a
    // state this test has to create rather than assume.
    await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));
    const before = await request(ctx.http()).get(url()).set(brand());
    expect(before.status).toBe(200);
    expect(before.body).toEqual([]);

    const saved = await request(ctx.http()).put(url()).set(brand()).send([
      { dayOfWeek: 0, startsAt: '10:00', endsAt: '13:00', maxVisitors: 20 },
      { dayOfWeek: 0, startsAt: '16:00', endsAt: '20:00', maxVisitors: 8 },
      { dayOfWeek: 3, startsAt: '09:00', endsAt: '11:00', maxVisitors: 5 },
    ]);
    expect(saved.status).toBe(200);
    expect(saved.body).toHaveLength(3);
    expect(saved.body.filter((w: any) => w.dayOfWeek === 0)).toHaveLength(2);
    expect(saved.body[0]).toMatchObject({ branchId: branchId(), maxVisitors: expect.any(Number) });
  });

  it('replaces the whole set on the next save', async () => {
    await request(ctx.http()).put(url()).set(brand()).send([{ dayOfWeek: 1, startsAt: '09:00', endsAt: '10:00', maxVisitors: 3 }]);
    const again = await request(ctx.http()).put(url()).set(brand()).send([{ dayOfWeek: 5, startsAt: '12:00', endsAt: '14:00', maxVisitors: 9 }]);
    expect(again.body).toHaveLength(1);
    expect(again.body[0]).toMatchObject({ dayOfWeek: 5, maxVisitors: 9 });
    const rows = await ctx.db.select().from(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));
    expect(rows).toHaveLength(1);
  });

  it('refuses overlapping windows on the same day, and a window that ends before it starts', async () => {
    const overlap = await request(ctx.http()).put(url()).set(brand()).send([
      { dayOfWeek: 2, startsAt: '10:00', endsAt: '13:00', maxVisitors: 4 },
      { dayOfWeek: 2, startsAt: '12:00', endsAt: '15:00', maxVisitors: 4 },
    ]);
    expect(overlap.status).toBe(400);
    const backwards = await request(ctx.http()).put(url()).set(brand()).send([{ dayOfWeek: 2, startsAt: '15:00', endsAt: '12:00', maxVisitors: 4 }]);
    expect(backwards.status).toBe(400);
    const noCapacity = await request(ctx.http()).put(url()).set(brand()).send([{ dayOfWeek: 2, startsAt: '10:00', endsAt: '12:00', maxVisitors: 0 }]);
    expect(noCapacity.status).toBe(400);
  });

  it('keeps another brand out and 404s an unknown branch', async () => {
    const other = await request(ctx.http()).get(url()).set(headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId));
    expect(other.status).toBe(404);
    const unknown = await request(ctx.http()).get('/v1/brand/branches/00000000-0000-4000-8000-000000000000/visit-windows').set(brand());
    expect(unknown.status).toBe(404);
  });

  it('leaves the opening hours table alone', async () => {
    // Hours are written through their own PUT and are untouched by a window save.
    const before = await ctx.db.select().from(schema.branchWorkingHours).where(eq(schema.branchWorkingHours.branchId, branchId()));
    const saved = await request(ctx.http()).put(url()).set(brand()).send([{ dayOfWeek: 4, startsAt: '08:00', endsAt: '09:00', maxVisitors: 2 }]);
    expect(saved.status).toBe(200);
    const after = await ctx.db.select().from(schema.branchWorkingHours).where(eq(schema.branchWorkingHours.branchId, branchId()));
    expect(after).toHaveLength(before.length);
  });
});
