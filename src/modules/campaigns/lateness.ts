import { endOfDayInZone } from '../../common/local-day.js';

/**
 * A booked visit whose day has ended, with nothing submitted, reads as late. Day granularity in
 * the branch's own country: a visit at 11:00 is not late at 11:01, it is late once that day is
 * over there. A reading, not a state, and one rule for both sides: the influencer app and the
 * brand's campaign page read it from here.
 */
export function withLate<T extends { executionStatus: string; visitAt: Date | string | null; countryCode?: string | null }>(rows: T[]) {
  const now = new Date();
  return rows.map(({ countryCode, ...row }) => {
    let late = false;
    // Lateness is about the work, not the agreement: an agreed invitation nobody booked is not late.
    if (row.executionStatus === 'BOOKED' && row.visitAt != null) {
      const visitAt = new Date(row.visitAt);
      try {
        late = endOfDayInZone(countryCode ?? null, 0, visitAt) < now;
      } catch {
        late = visitAt.getTime() + 24 * 3600_000 < now.getTime();
      }
    }
    return { ...row, late };
  });
}
