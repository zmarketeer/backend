import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { OPERATING_TIMEZONE, endOfDayInZone, instantInZone, todayInOperatingZone, zonedVisitSlot } from '../src/common/local-day.js';

describe('endOfDayInZone', () => {
  it('ends the picked day at Cairo midnight, not at midnight UTC', () => {
    // 02:00 on 8 December in Cairo is when the old UTC midnight landed.
    const at = endOfDayInZone('EG', 5, new Date('2026-12-08T00:00:00Z'));
    expect(at.toISOString()).toBe('2026-12-13T21:59:59.999Z');
  });

  it('uses the country offset for Saudi Arabia', () => {
    expect(endOfDayInZone('SA', 0, new Date('2026-12-08T00:00:00Z')).toISOString()).toBe('2026-12-08T20:59:59.999Z');
  });

  it('follows Cairo into daylight saving', () => {
    // Egypt runs UTC+3 in summer, so the same wall clock is one hour earlier in UTC.
    expect(endOfDayInZone('EG', 0, new Date('2026-07-01T00:00:00Z')).toISOString()).toBe('2026-07-01T20:59:59.999Z');
  });

  it('refuses a country it has no zone for instead of falling back to UTC', () => {
    expect(() => endOfDayInZone('FR', 3)).toThrow(BadRequestException);
    expect(() => endOfDayInZone(null, 3)).toThrow(BadRequestException);
  });

  it('counts from the local day, so a deadline set late at night still starts tomorrow', () => {
    // 22:30 UTC on the 8th is already the 9th in Cairo: five days lands on the 14th, not the 13th.
    expect(endOfDayInZone('EG', 5, new Date('2026-12-08T22:30:00Z')).toISOString()).toBe('2026-12-14T21:59:59.999Z');
  });
});

describe('instantInZone', () => {
  it('writes a visit as the wall clock the branch reads, in each country', () => {
    const now = new Date('2026-12-08T00:00:00Z');
    expect(zonedVisitSlot('EG', instantInZone({ countryCode: 'EG', daysFromNow: 2, hour: 17, minute: 30, now }))).toEqual({ dateKey: '2026-12-10', dayOfWeek: 4, hhmm: '17:30' });
    expect(zonedVisitSlot('SA', instantInZone({ countryCode: 'SA', daysFromNow: 2, hour: 16, minute: 0, now }))).toEqual({ dateKey: '2026-12-10', dayOfWeek: 4, hhmm: '16:00' });
  });

  it('is the inverse of zonedVisitSlot across Cairo daylight saving', () => {
    // Egypt runs UTC+3 in July, so 16:00 on the branch clock is 13:00 UTC, not 14:00.
    const at = instantInZone({ countryCode: 'EG', daysFromNow: 0, hour: 16, minute: 0, now: new Date('2026-07-01T00:00:00Z') });
    expect(at.toISOString()).toBe('2026-07-01T13:00:00.000Z');
    expect(zonedVisitSlot('EG', at).hhmm).toBe('16:00');
  });

  it('refuses a country it has no zone for instead of falling back to UTC', () => {
    expect(() => instantInZone({ countryCode: 'FR', daysFromNow: 0, hour: 16 })).toThrow(BadRequestException);
    expect(() => instantInZone({ countryCode: null, daysFromNow: 0, hour: 16 })).toThrow(BadRequestException);
  });
});

/**
 * "Today" is the operating zone's day, not the server's UTC day.
 *
 * These two cases are the whole defect: at 22:30Z it is already the 20th in Cairo and at 21:30Z it is
 * already the 20th in Riyadh, while `new Date().toISOString()` still says the 19th. Every calendar
 * comparison that read the UTC day accepted "yesterday" as "today" for the two hours after midnight in
 * Cairo (three in Riyadh), and main went red in that window every night without a code change.
 */
describe('the operating day', () => {
  it('is the zone day, not the UTC day, either side of midnight', () => {
    expect(todayInOperatingZone(new Date('2026-12-19T22:30:00Z'), 'Africa/Cairo')).toBe('2026-12-20');
    expect(todayInOperatingZone(new Date('2026-12-19T21:30:00Z'), 'Asia/Riyadh')).toBe('2026-12-20');
    // The same instant in UTC, which is what the code used to compare against.
    expect(new Date('2026-12-19T22:30:00Z').toISOString().slice(0, 10)).toBe('2026-12-19');
    // And the day is unchanged in the middle of the day.
    expect(todayInOperatingZone(new Date('2026-12-19T12:00:00Z'), 'Africa/Cairo')).toBe('2026-12-19');
  });

  it('defaults to the configured operating zone', () => {
    expect(todayInOperatingZone(new Date('2026-12-19T22:30:00Z'))).toBe(todayInOperatingZone(new Date('2026-12-19T22:30:00Z'), OPERATING_TIMEZONE));
  });
});
