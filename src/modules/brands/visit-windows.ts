/**
 * Visit windows, derived in one place.
 *
 * A branch's booking capacity is held in `visit_windows`, and there are exactly three writers of it:
 * the brand's own window save (`PUT /v1/brand/branches/:id/visit-windows`), the hours save that fills
 * a branch which has never had windows, and campaign publish, which fills a branch that prints visit
 * hours and has none. The last two derive from the same hours rows, so the rule lives here rather than
 * being written twice and drifting: one window per open visit day, carrying that day's visit times.
 *
 * The capacity is one because that is what the hours themselves say: a visit-hours row describes a
 * single window, and nothing in it says how many people fit. A brand that wants two visitors in a slot
 * sets the capacity on the window itself.
 */

import { asc, eq } from 'drizzle-orm';
import { schema, type Db } from '../../db/db.js';

type DbExecutor = Pick<Db, 'select'>;

/** Day names as this product reads a week: Sunday first, matching `dayOfWeek`. */
export const DAY_NAMES = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

export type WorkingHoursRow = {
  kind: string;
  dayOfWeek: number;
  isClosed: boolean;
  opensAt?: string | null;
  closesAt?: string | null;
};

export type DerivedVisitWindow = { dayOfWeek: number; startsAt: string; endsAt: string; maxVisitors: number };

/**
 * The windows a set of hours implies: every visit day that is open and has times, one window each.
 * A visit day with no times yields nothing rather than a window at midnight, because a window with
 * invented times is a slot somebody can book into a shut branch.
 */
export function deriveVisitWindows(rows: WorkingHoursRow[], capacity = 1): DerivedVisitWindow[] {
  return rows
    .filter((r) => r.kind === 'VISIT' && !r.isClosed && Boolean(r.opensAt) && Boolean(r.closesAt))
    .map((r) => ({ dayOfWeek: r.dayOfWeek, startsAt: r.opensAt as string, endsAt: r.closesAt as string, maxVisitors: capacity }));
}

/**
 * Does the branch print visit hours at all? A closed visit day is a day it prints as shut, which is a
 * statement rather than a promise, so only open rows count here.
 */
export function hasOpenVisitHours(rows: WorkingHoursRow[]): boolean {
  return rows.some((r) => r.kind === 'VISIT' && !r.isClosed);
}

/** The visit days the branch prints as closed, named for a message a person reads. */
export function closedVisitDayNames(rows: WorkingHoursRow[]): string[] {
  return rows.filter((r) => r.kind === 'VISIT' && r.isClosed).map((r) => DAY_NAMES[r.dayOfWeek] ?? String(r.dayOfWeek));
}

/** Loads a branch's working and visit hours ordered by kind and day of week. */
export async function loadBranchWorkingHours(exec: DbExecutor, branchId: string) {
  return exec
    .select({
      id: schema.branchWorkingHours.id,
      branchId: schema.branchWorkingHours.branchId,
      kind: schema.branchWorkingHours.kind,
      dayOfWeek: schema.branchWorkingHours.dayOfWeek,
      isClosed: schema.branchWorkingHours.isClosed,
      opensAt: schema.branchWorkingHours.opensAt,
      closesAt: schema.branchWorkingHours.closesAt,
    })
    .from(schema.branchWorkingHours)
    .where(eq(schema.branchWorkingHours.branchId, branchId))
    .orderBy(asc(schema.branchWorkingHours.kind), asc(schema.branchWorkingHours.dayOfWeek));
}
