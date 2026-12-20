import { utcDayKey } from '../../common/local-day.js';

export interface SnapshotPoint {
  day: string;
  /** Null on a day the provider answered without publishing a count. Those days are not points. */
  followers: number | null;
}

/** Ordinary least squares on day index. Returns a flat projection when there is no usable trend. */
export function linearForecast(points: SnapshotPoint[], horizonDays = 7): { day: string; followers: number }[] {
  const clean = points
    .map((p, i) => ({ x: i, y: p.followers, day: p.day }))
    .filter((p): p is { x: number; y: number; day: string } => Number.isFinite(p.y));
  if (clean.length < 2) return [];
  const n = clean.length;
  const meanX = clean.reduce((s, p) => s + p.x, 0) / n;
  const meanY = clean.reduce((s, p) => s + p.y, 0) / n;
  const denom = clean.reduce((s, p) => s + (p.x - meanX) ** 2, 0);
  const slope = denom === 0 ? 0 : clean.reduce((s, p) => s + (p.x - meanX) * (p.y - meanY), 0) / denom;
  const intercept = meanY - slope * meanX;
  const lastDay = new Date(`${clean[clean.length - 1].day}T00:00:00Z`).getTime();
  return Array.from({ length: horizonDays }, (_, i) => {
    const x = n + i;
    // A date key plus whole days: arithmetic on a calendar date, not a boundary decided in a zone.
    const day = utcDayKey(new Date(lastDay + (i + 1) * 86_400_000));
    return { day, followers: Math.max(0, Math.round(intercept + slope * x)) };
  });
}
