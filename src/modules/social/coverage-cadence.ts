/**
 * How often a coverage's post is worth reading again.
 *
 * WORK.md item 22 sets a taper, and the shape of it is about what a post's numbers actually do: they
 * move fast in the first day, settle over the first week, and then creep. Reading every post every
 * day would pay a metered provider for a number that has not changed; reading once and stopping would
 * keep the campaign's report frozen at whatever the first hour said.
 *
 *   the first 24 hours    every 4 hours
 *   day 2 to day 7        once a day
 *   day 8 to day 30       once every 7 days
 *   after day 30          never again
 *
 * The clock runs from the moment she filed the post, not from the campaign's dates: a post published
 * late in a long campaign is young even when the campaign is old, and it is the post that moves.
 *
 * Nothing here asks the platform whether the post exists. That is the archive's question (items 26-32),
 * and a coverage whose post was deleted keeps this schedule until the deletion is detected.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The four bands of item 22, in the order a post passes through them. */
export const COVERAGE_READ_INTERVALS = {
  /** The first day: the post is live and its numbers are moving. */
  firstDayMs: 4 * HOUR_MS,
  /** Days 2 to 7: it has settled, and a daily reading still shows a trend. */
  firstWeekMs: DAY_MS,
  /** Days 8 to 30: the long tail, where a weekly reading is enough to see anything change. */
  longTailMs: 7 * DAY_MS,
  /** After this age the post is closed to reading: the campaign is reported and the number is history. */
  stopAfterMs: 30 * DAY_MS,
} as const;

/**
 * The interval this post is on, given how old it is, or null when the schedule has stopped.
 *
 * Exported because two callers need the same answer in different shapes: the sweep asks whether a row
 * is due, and the API asks when the next reading is expected, and both are wrong if they disagree
 * about where a band ends.
 */
export function coverageReadIntervalMs(ageMs: number): number | null {
  if (ageMs < 0) return COVERAGE_READ_INTERVALS.firstDayMs; // a clock that moved backwards reads as brand new
  if (ageMs < DAY_MS) return COVERAGE_READ_INTERVALS.firstDayMs;
  if (ageMs < 7 * DAY_MS) return COVERAGE_READ_INTERVALS.firstWeekMs;
  if (ageMs < COVERAGE_READ_INTERVALS.stopAfterMs) return COVERAGE_READ_INTERVALS.longTailMs;
  return null;
}

export type CoverageReadState = {
  /** When she filed the post. The age the taper is measured from. */
  submittedAt: Date;
  /** The last successful read of its counters, or null when it has never been read. */
  lastReadAt: Date | null;
  /**
   * When the platform confirmed the post is gone, or null while it is still there.
   *
   * A deleted post stops the schedule outright (WORK.md item 31): the taper exists to follow numbers that move,
   * and a post that no longer exists has no numbers to follow. Continuing would pay a metered provider to be told
   * 404 every four hours, and every one of those calls is a fact we already have.
   */
  deletedAt?: Date | null;
};

/**
 * Whether this coverage's counters are due a read.
 *
 * A post never read is due, however young: no reading is not the same as a fresh reading, and a row
 * that waited for a full interval before its first read would show nothing for hours after she
 * submitted. A failed read does not advance `lastReadAt` - the caller stores its own note and leaves
 * the timestamp alone - so a failure is retried on the next run rather than being treated as a reading.
 */
export function coverageReadDue(state: CoverageReadState, now: Date): boolean {
  // A deletion outranks the taper: the post is gone, so there is nothing left to read and no later band that
  // brings it back.
  if (state.deletedAt) return false;
  const ageMs = now.getTime() - state.submittedAt.getTime();
  const interval = coverageReadIntervalMs(ageMs);
  if (interval === null) return false;
  if (state.lastReadAt === null) return true;
  const since = now.getTime() - state.lastReadAt.getTime();
  // A last read in the future is treated as due rather than trusted: waiting out a negative interval
  // would stop reading the post for as long as the clock stayed wrong.
  if (since < 0) return true;
  return since >= interval;
}

/** When the next read is expected, for a screen that says so rather than leaving the row blank. */
export function nextCoverageReadAt(state: CoverageReadState, now: Date): Date | null {
  // A deleted post has no next reading, and a screen showing one would promise a read that will never happen.
  if (state.deletedAt) return null;
  const ageMs = now.getTime() - state.submittedAt.getTime();
  const interval = coverageReadIntervalMs(ageMs);
  if (interval === null) return null;
  const base = state.lastReadAt ?? state.submittedAt;
  const at = new Date(base.getTime() + interval);
  return at.getTime() < now.getTime() ? now : at;
}
