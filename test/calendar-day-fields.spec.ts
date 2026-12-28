import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { calendarDay, isRealDay } from '../src/common/calendar-day.js';

/**
 * A date field refuses a day that is not a day, before the database has to.
 *
 * Read off the API log: `POST /v1/brand/campaigns` answered **500** when `invitationDeadline` was `0000-00-00`.
 * The shape-only regex accepted it - it is four digits, a dash, two digits, a dash, two digits - and Postgres then
 * refused the row, so the caller saw a server error for a value the schema had already approved, on a field whose
 * error message could have said what was wrong.
 *
 * Every date field with that pattern now uses the same check, so this file pins the check itself and one route that
 * was actually reported.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 2);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

const create = (overrides: Record<string, unknown> = {}) =>
  request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({
      deliverables: [{ key: 'post', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }],
      name: 'Date field campaign',
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      budget: 50_000,
      ...overrides,
    });

describe('a day that is not on the calendar', () => {
  it('refuses 0000-00-00 with a 400 that names the field, instead of a 500 from the database', async () => {
    const res = await create({ invitationDeadline: '0000-00-00' });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Validation failed');
    expect(res.body.issues.map((issue: { path: string[] }) => issue.path.join('.'))).toContain('invitationDeadline');
  });

  it('refuses a day the month does not have, on every date field the create takes', async () => {
    for (const field of ['startsOn', 'endsOn', 'invitationDeadline']) {
      const res = await create({ [field]: '2026-02-31' });
      expect(res.status, `${field} accepted 2026-02-31`).toBe(400);
      expect(res.body.issues.map((issue: { path: string[] }) => issue.path.join('.'))).toContain(field);
    }
  });

  it('still accepts a real day', async () => {
    const res = await create({ invitationDeadline: '2026-12-29' });
    expect(res.status).toBe(201);
    expect(res.body.invitationDeadline).toBe('2026-12-29');
  });
});

describe('the check itself', () => {
  it('accepts the days it should and refuses the ones Postgres would', () => {
    for (const good of ['2026-12-28', '2024-02-29', '1996-04-17', '2026-01-01']) {
      expect(isRealDay(good), good).toBe(true);
      expect(calendarDay.safeParse(good).success, good).toBe(true);
    }
    for (const bad of ['0000-00-00', '2026-02-31', '2026-13-01', '2026-00-10', '2026-04-31', '2025-02-29', '0000-01-01', '2026-1-1']) {
      expect(isRealDay(bad), bad).toBe(false);
      expect(calendarDay.safeParse(bad).success, bad).toBe(false);
    }
  });
});
