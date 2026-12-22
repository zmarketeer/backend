/**
 * Where the points of a series came from, as one value a screen can print.
 *
 * The table now labels every row DEMO or MEASURED, and the rule is that a read never mixes the two silently. A series
 * can still contain both, because a real read may start landing on a channel that already had seeded history, and
 * that case must not be reported as either one: it is MIXED, which a screen says out loud rather than drawing a line
 * that is half measurement.
 */
export type SeriesSource = 'DEMO' | 'MEASURED' | 'MIXED';

/** Null when there is no series at all: no points is not the same statement as "measured". */
export function seriesSourceOf(rows: { source: string }[]): SeriesSource | null {
  if (rows.length === 0) return null;
  const demo = rows.some((r) => r.source === 'DEMO');
  const measured = rows.some((r) => r.source === 'MEASURED');
  if (demo && measured) return 'MIXED';
  return demo ? 'DEMO' : 'MEASURED';
}
