import { describe, expect, it } from 'vitest';
import { dailyDeltas, type DailyPoint } from '../src/modules/social/coverage-daily.js';

/**
 * WORK.md items 36 and 40: the day-by-day series and the difference it exists to compute.
 *
 * The cases that matter are the ones where the arithmetic could quietly invent something: a gap in the readings, a
 * counter the platform did not report, and a number that went down.
 */
const point = (day: string, views: number | null, likes: number | null = null): DailyPoint => ({
  day,
  views,
  likes,
  comments: null,
  shares: null,
  saves: null,
});

describe('the daily difference', () => {
  it('subtracts each reading from the one before it', () => {
    const series = dailyDeltas([point('2026-12-20', 1000), point('2026-12-21', 1500), point('2026-12-22', 1800)]);
    expect(series.map((row) => row.delta.views)).toEqual([null, 500, 300]);
    // The first point has nothing to subtract from, and null is that answer - not the total.
    expect(series[0].daysSincePrevious).toBeNull();
    expect(series[1].daysSincePrevious).toBe(1);
  });

  it('keeps a decrease, because a counter that went down is a reading and not a mistake to smooth over', () => {
    const series = dailyDeltas([point('2026-12-20', 1000), point('2026-12-21', 950)]);
    expect(series[1].delta.views).toBe(-50);
  });

  it('says how many days a point covers when readings were missed, rather than implying one', () => {
    // Nothing was read on the 21st, so the 22nd's change is two days' worth and says so.
    const series = dailyDeltas([point('2026-12-20', 1000), point('2026-12-22', 1600)]);
    expect(series[1].delta.views).toBe(600);
    expect(series[1].daysSincePrevious).toBe(2);
  });

  it('answers null for a counter that was absent, never zero', () => {
    // The 21st carried no view count at all: the change into the 22nd cannot be computed, and 0 would claim it did not move.
    const series = dailyDeltas([point('2026-12-20', 1000), point('2026-12-21', null), point('2026-12-22', 1200)]);
    expect(series[1].delta.views).toBeNull();
    expect(series[2].delta.views).toBeNull();
    expect(series[1].views).toBeNull();
  });

  it('orders the points itself, so a report cannot compute a difference backwards', () => {
    const series = dailyDeltas([point('2026-12-22', 1800), point('2026-12-20', 1000), point('2026-12-21', 1500)]);
    expect(series.map((row) => row.day)).toEqual(['2026-12-20', '2026-12-21', '2026-12-22']);
    expect(series.map((row) => row.delta.views)).toEqual([null, 500, 300]);
  });
});
