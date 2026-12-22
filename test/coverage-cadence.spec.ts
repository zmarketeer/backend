import { describe, expect, it } from 'vitest';
import {
  COVERAGE_READ_INTERVALS,
  coverageReadDue,
  coverageReadIntervalMs,
  nextCoverageReadAt,
} from '../src/modules/social/coverage-cadence.js';

/**
 * WORK.md item 22: the taper, one case per band and one at each edge, because a band boundary is where
 * a schedule either keeps reading or stops, and an off-by-one there is a month of extra provider calls
 * or a post that is never read again.
 */
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(Date.UTC(2026, 11, 22, 0, 0, 0) + ms);
const submitted = at(0);

describe('the coverage read taper', () => {
  it('reads every four hours for the first day', () => {
    expect(coverageReadIntervalMs(0)).toBe(4 * HOUR);
    expect(coverageReadIntervalMs(23 * HOUR)).toBe(4 * HOUR);
    expect(coverageReadIntervalMs(DAY - 1)).toBe(4 * HOUR);
  });

  it('reads once a day from day 2 to day 7', () => {
    expect(coverageReadIntervalMs(DAY)).toBe(DAY);
    expect(coverageReadIntervalMs(3 * DAY)).toBe(DAY);
    expect(coverageReadIntervalMs(7 * DAY - 1)).toBe(DAY);
  });

  it('reads once a week from day 8 to day 30', () => {
    expect(coverageReadIntervalMs(7 * DAY)).toBe(7 * DAY);
    expect(coverageReadIntervalMs(20 * DAY)).toBe(7 * DAY);
    expect(coverageReadIntervalMs(COVERAGE_READ_INTERVALS.stopAfterMs - 1)).toBe(7 * DAY);
  });

  it('stops after day 30, and a clock that moved backwards reads as brand new rather than never', () => {
    expect(coverageReadIntervalMs(30 * DAY)).toBeNull();
    expect(coverageReadIntervalMs(400 * DAY)).toBeNull();
    expect(coverageReadIntervalMs(-5 * DAY)).toBe(4 * HOUR);
  });
});

describe('whether a coverage is due a read', () => {
  it('reads a post that was never read, whatever its age inside the window', () => {
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: null }, at(1 * HOUR))).toBe(true);
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: null }, at(20 * DAY))).toBe(true);
  });

  it('holds a young post until four hours have passed since its last read', () => {
    const state = { submittedAt: submitted, lastReadAt: at(1 * HOUR) };
    expect(coverageReadDue(state, at(4 * HOUR + 59 * 60 * 1000))).toBe(false);
    expect(coverageReadDue(state, at(5 * HOUR))).toBe(true);
  });

  it('holds a settled post for a day, and a long-tail post for a week', () => {
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: at(3 * DAY) }, at(3 * DAY + 23 * HOUR))).toBe(false);
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: at(3 * DAY) }, at(4 * DAY))).toBe(true);

    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: at(10 * DAY) }, at(16 * DAY + 23 * HOUR))).toBe(false);
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: at(10 * DAY) }, at(17 * DAY))).toBe(true);
  });

  it('never reads a post past day 30, even one that has never been read', () => {
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: null }, at(30 * DAY))).toBe(false);
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: at(29 * DAY) }, at(31 * DAY))).toBe(false);
  });

  it('treats a last read in the future as due rather than trusting it', () => {
    expect(coverageReadDue({ submittedAt: submitted, lastReadAt: at(6 * HOUR) }, at(2 * HOUR))).toBe(true);
  });

  it('says when the next read is expected, and nothing once the schedule has stopped', () => {
    expect(nextCoverageReadAt({ submittedAt: submitted, lastReadAt: at(1 * HOUR) }, at(2 * HOUR))?.toISOString()).toBe(at(5 * HOUR).toISOString());
    // A row that has waited past its interval answers "now" rather than a time in the past.
    expect(nextCoverageReadAt({ submittedAt: submitted, lastReadAt: at(1 * HOUR) }, at(9 * HOUR))?.toISOString()).toBe(at(9 * HOUR).toISOString());
    expect(nextCoverageReadAt({ submittedAt: submitted, lastReadAt: null }, at(31 * DAY))).toBeNull();
  });
});
