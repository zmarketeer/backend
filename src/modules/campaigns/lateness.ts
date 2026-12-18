import { endOfDayInZone } from '../../common/local-day.js';

/** Whether a booked visit's local day (plus optional grace hours) has ended before `now`. */
export function isVisitPastGrace(
  visitAt: Date | string,
  countryCode: string | null | undefined,
  graceHours = 0,
  now = new Date(),
): boolean {
  const graceMs = Math.max(0, graceHours) * 3600_000;
  const visitDate = new Date(visitAt);
  try {
    return endOfDayInZone(countryCode ?? null, 0, visitDate).getTime() + graceMs < now.getTime();
  } catch {
    return visitDate.getTime() + 24 * 3600_000 + graceMs < now.getTime();
  }
}

/**
 * A booked visit whose day has ended, with nothing submitted, reads as late. Day granularity in
 * the branch's own country: a visit at 11:00 is not late at 11:01, it is late once that day is
 * over there. A reading, not a state, and one rule for both sides: the influencer app and the
 * brand's campaign page read it from here.
 */
export function withLate<T extends { executionStatus: string; visitAt: Date | string | null; countryCode?: string | null }>(
  rows: T[],
  // Hours of grace after the branch's day ends. Zero is the rule as it has always been, and the value
  // is the platform setting `visits.noShowGraceHours`, read by the caller at the moment it renders.
  graceHours = 0,
) {
  const now = new Date();
  return rows.map(({ countryCode, ...row }) => {
    // Lateness is about the work, not the agreement: an agreed invitation nobody booked is not late.
    const late =
      row.executionStatus === 'BOOKED' && row.visitAt != null
        ? isVisitPastGrace(row.visitAt, countryCode, graceHours, now)
        : false;
    return { ...row, late };
  });
}
