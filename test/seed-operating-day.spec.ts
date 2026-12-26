import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { todayInOperatingZone } from '../src/common/local-day.js';
import { createTestDb } from './db-fixtures.js';
import { seedDemo } from '../src/db/seed-data.js';

/**
 * The seed's days are the operating zone's days.
 *
 * The demo used to build its dates from the UTC day, so for two hours every night the seeded campaigns and
 * metrics sat on a different day from the one the screens read, and the console's coverage queue came up
 * empty. The clock is pinned at 23:30Z - half past one in the morning in Cairo, still the 19th in UTC - which
 * is the hour where the two answers disagree. Put the UTC day back in the seed and this test fails.
 */
describe('the seeded days', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fall on the operating day when the UTC day is still behind it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-19T23:30:00Z'));
    // The two answers, stated: the operating day is the 20th while UTC is still the 19th.
    expect(todayInOperatingZone()).toBe('2026-12-20');
    expect(new Date().toISOString().slice(0, 10)).toBe('2026-12-19');

    const ctx = await createTestDb();
    await seedDemo(ctx.db, { reset: true, influencerCount: 4, demoPush: false });

    // The seed writes fourteen days of metrics ending today, so the newest day is the seed's own idea of today.
    const result = (await ctx.db.execute(sql`select max(day)::text as latest from campaign_daily_metrics`)) as unknown as {
      rows: { latest: string }[];
    };
    expect(result.rows[0].latest).toBe('2026-12-20');
    await ctx.close();
  }, 120_000);
});
