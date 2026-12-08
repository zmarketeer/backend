import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { endOfDayInZone } from '../src/common/local-day.js';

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
