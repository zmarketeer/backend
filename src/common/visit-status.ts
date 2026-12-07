/**
 * A visit has one truth: the day it is booked for. An invitation cannot be COMPLETED while its
 * visit is still ahead, and a QR code for a completed visit is pointless, so the status is
 * derived from the date rather than stored as an independent value.
 */
export type VisitStatus = 'VISIT_BOOKED' | 'COMPLETED';

/** Booked before and on the day of the visit; completed from the next day on. */
export function statusForVisit(visitAt: Date, now: Date): VisitStatus {
  const dayAfterVisit = Date.UTC(visitAt.getUTCFullYear(), visitAt.getUTCMonth(), visitAt.getUTCDate() + 1);
  return now.getTime() >= dayAfterVisit ? 'COMPLETED' : 'VISIT_BOOKED';
}
