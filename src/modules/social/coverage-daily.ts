/**
 * A coverage's numbers, day by day, and what moved between them (WORK.md items 36 and 40).
 *
 * A post's counters are cumulative: views at 10:00 is everything the post has ever had. So the thing a campaign
 * report wants is not the number but the change in it, and the change is only honest if it is computed from two
 * readings of the same counter rather than from a stored "today" someone subtracted once.
 *
 * Three rules, and each of them exists because the alternative invents a fact:
 *
 * - **A day nobody read has no point.** Not a zero: zero views is a fact about a post, and a day with no reading is
 *   the absence of one. A series with a gap says so by not having the day in it.
 * - **A counter the platform did not report is null, and a delta against null is null.** A read that carried no
 *   comment count cannot be turned into "no new comments".
 * - **A delta may be negative.** A platform that recounts, or a post that loses a like, is a real reading going
 *   down. Clamping at zero would turn a fact into a nicer-looking one.
 */
export type DailyPoint = {
  day: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
};

export type DailyDelta = DailyPoint & {
  /** How many days this point covers since the previous one: more than one when readings were missed. */
  daysSincePrevious: number | null;
  /** Change since the previous point. Null on the first point, and null where either reading was absent. */
  delta: {
    views: number | null;
    likes: number | null;
    comments: number | null;
    shares: number | null;
    saves: number | null;
  };
};

const COUNTERS = ['views', 'likes', 'comments', 'shares', 'saves'] as const;

/** Whole days between two `YYYY-MM-DD` keys, in UTC: the keys are already local days, so this only counts them. */
function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/**
 * The series with the change between each point and the one before it.
 *
 * Points are taken as given and sorted by day: the caller reads them from one table keyed by day, and a report that
 * reordered them would compute a delta backwards.
 */
export function dailyDeltas(points: readonly DailyPoint[]): DailyDelta[] {
  const ordered = [...points].sort((a, b) => a.day.localeCompare(b.day));
  return ordered.map((point, index) => {
    const previous = index === 0 ? null : ordered[index - 1]!;
    const delta = Object.fromEntries(
      COUNTERS.map((counter) => {
        const now = point[counter];
        const before = previous ? previous[counter] : null;
        // Null when there is nothing to subtract from, and null when either reading was absent - never zero.
        return [counter, previous && now !== null && before !== null ? now - before : null];
      }),
    ) as DailyDelta['delta'];
    return {
      ...point,
      daysSincePrevious: previous ? daysBetween(previous.day, point.day) : null,
      delta,
    };
  });
}
