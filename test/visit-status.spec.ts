import { describe, expect, it } from 'vitest';
import { statusForVisit } from '../src/common/visit-status.js';

const visit = new Date('2026-12-10T17:00:00.000Z');

describe('statusForVisit', () => {
  it('is booked while the visit is still ahead', () => {
    expect(statusForVisit(visit, new Date('2026-12-07T09:00:00.000Z'))).toBe('VISIT_BOOKED');
  });

  it('is still booked on the day of the visit, before the hour', () => {
    expect(statusForVisit(visit, new Date('2026-12-10T08:00:00.000Z'))).toBe('VISIT_BOOKED');
  });

  it('is still booked on the day of the visit, after the hour, until the day ends', () => {
    expect(statusForVisit(visit, new Date('2026-12-10T21:30:00.000Z'))).toBe('VISIT_BOOKED');
  });

  it('is completed from the next day on', () => {
    expect(statusForVisit(visit, new Date('2026-12-11T00:00:00.000Z'))).toBe('COMPLETED');
  });

  it('never says completed for a visit that has not happened', () => {
    expect(statusForVisit(visit, new Date('2026-12-09T23:59:59.000Z'))).not.toBe('COMPLETED');
  });
});
