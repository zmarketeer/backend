/**
 * A timestamp on its way out of the API.
 *
 * Two ways of reading the same column give two shapes. A drizzle select hands back a `Date`, which
 * JSON writes as `2026-12-10T12:36:23.287Z`. A raw `db.execute(sql...)` hands back Postgres' own text
 * form, `2026-12-10 12:36:23.287+00`: a space where the contract says `T`, and an offset that is not a
 * full `+HH:MM`. A screen that formats one shape and not the other prints a bare date where it should
 * print a time, and that is exactly what happened to the staff screen's last-session column.
 *
 * So the raw selects pass their timestamps through here, and the API speaks one shape: an ISO 8601
 * instant in UTC. A value that cannot be read as a moment is returned untouched rather than replaced
 * with a plausible date, because a wrong instant is worse than an obviously unparsed one.
 */
export function isoInstant(value: unknown): unknown {
  if (value === null || value === undefined || value === '') return value ?? null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  // Postgres separates date and time with a space; Date wants a T.
  const normalised = text.includes(' ') ? text.replace(' ', 'T') : text;
  // Postgres writes a two-digit offset (`+00`); Date wants `+00:00`.
  const withMinutes = /[+-]\d{2}$/.test(normalised) ? `${normalised}:00` : normalised;
  const at = new Date(withMinutes);
  return Number.isNaN(at.getTime()) ? text : at.toISOString();
}

/** The same, applied to the named fields of one row. Fields the row does not have are left alone. */
export function withInstants<T extends Record<string, unknown>>(row: T, keys: readonly string[]): T {
  const out: Record<string, unknown> = { ...row };
  for (const key of keys) if (key in out) out[key] = isoInstant(out[key]);
  return out as T;
}
