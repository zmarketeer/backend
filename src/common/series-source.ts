/**
 * Where the points of a series came from, as one value a screen can print.
 *
 * The table now labels every row DEMO or MEASURED, and the rule is that a read never mixes the two silently. A series
 * can still contain both, because a real read may start landing on a channel that already had seeded history, and
 * that case must not be reported as either one: it is MIXED, which a screen says out loud rather than drawing a line
 * that is half measurement.
 */
export type SeriesSource = 'DEMO' | 'MEASURED' | 'MIXED';

/**
 * Null when there is no series at all: no points is not the same statement as "measured".
 *
 * A row whose source is null is a row whose writer said nothing. It cannot be folded into either label, and a series
 * that holds one beside a label is not that label either: one unknown point is enough that the whole line is not all
 * demo, and not all measurement. So unknown next to anything is MIXED, and a series where every point is unknown is
 * null - the same "nobody said" the row itself carries. `metric_snapshots.source` is required, so no such row exists
 * there; `campaign_daily_metrics.source` is nullable, so this is where it matters.
 */
export function seriesSourceOf(rows: { source: string | null }[]): SeriesSource | null {
  if (rows.length === 0) return null;
  const kinds = new Set(rows.map((r) => r.source));
  if (kinds.size === 1) {
    const [only] = [...kinds];
    return only === 'DEMO' || only === 'MEASURED' || only === 'MIXED' ? only : null;
  }
  return 'MIXED';
}
