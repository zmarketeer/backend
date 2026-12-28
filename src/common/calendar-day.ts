import { z } from 'zod';

/**
 * A calendar day, as `YYYY-MM-DD`, that is actually a day.
 *
 * A shape-only regex accepts `0000-00-00` and `2026-02-31`: both match `\d{4}-\d{2}-\d{2}`, neither is a date, and
 * Postgres refuses the row. So the caller got a 500 for a value this schema had already approved - on a screen where
 * nothing the person could type would fix it, because the field had passed validation. This refuses what the database
 * refuses, as a 400 that names the field.
 *
 * The string shape is kept rather than switched to `z.coerce.date()`: these are days, not instants, and a day sent as
 * a Date is a day that can move when a server in another timezone reads it.
 */
export function isRealDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  // Year 0000 is not a year anybody meant, and month or day zero is the shape Postgres rejects with a 500.
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const asDate = new Date(Date.UTC(year, month - 1, day));
  return asDate.getUTCFullYear() === year && asDate.getUTCMonth() === month - 1 && asDate.getUTCDate() === day;
}

export const calendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD')
  .refine(isRealDay, 'That is not a day on the calendar');
