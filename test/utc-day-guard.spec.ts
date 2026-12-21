import { readFileSync } from 'node:fs';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The guard for a class of bug that keeps arriving unnoticed: a calendar day taken from UTC.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC date, and the product's days are the operating zone's.
 * Between midnight and 02:00 in Cairo the two differ, so a rule, a sentence or a filename written that way is
 * wrong for two hours every night - and nothing notices, because the code looks right and the tests run at
 * the wrong hour. Six of these were fixed in #479 and three more were found afterwards; this is the thing
 * that stops the tenth.
 *
 * It is an allowlist rather than a ban because two of them are correct, and each has to say why. A file that
 * needs a UTC day is not an exception to be tolerated: it is a decision, written down, that a reader can
 * argue with.
 */
const ALLOWED: Record<string, string> = {
  'src/common/local-day.ts': 'the UTC day helper itself: utcDayKey is defined here, and the doc comment above it names the case.',
  'src/modules/influencers/influencers.controller.ts': 'a date-only validator: it parses a yyyy-mm-dd string and compares it back to itself, so UTC is what makes the round trip exact.',
  'src/db/seed-data.ts': 'seeded demo data, written and read by the seed alone.',
};

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, found);
    else if (path.endsWith('.ts') && !path.endsWith('.spec.ts')) found.push(path);
  }
  return found;
}

const PATTERN = /toISOString\(\)\.slice\(\s*0\s*,\s*10\s*\)/;

/**
 * The same bug with the day hidden in a SQL string.
 *
 * `current_date` and `now()::date` are Postgres's day, and Postgres runs in UTC. A window written that way over a
 * column the application writes on the operating day - `metric_snapshots.day` is written by `runMetricsSnapshot`
 * with `todayInOperatingZone` - is two calendars meeting: for the first two hours of a Cairo night the window
 * covers one day more than it says. The first guard cannot see it, because the day is not a `toISOString` call.
 *
 * Nothing needs this today, so the list is empty on purpose. It is not a ban on the word: a bucket written and
 * read in UTC is a decision, and it belongs here with its reason.
 */
const SQL_DAY_ALLOWED: Record<string, string> = {};

/** Code only: a comment that names `current_date` to explain the rule is not an offender. */
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

const SQL_DAY = /\bcurrent_date\b|\bnow\(\)\s*::\s*date\b/;

describe('no calendar day is taken from UTC by accident', () => {
  it('every UTC day in src is one of the documented exceptions', () => {
    const offenders = sourceFiles('src')
      .map((path) => ({ path: path.replace(/\\/g, '/'), text: readFileSync(path, 'utf8') }))
      .filter(({ text }) => PATTERN.test(text))
      .map(({ path }) => path)
      .filter((path) => !(path in ALLOWED));

    expect(
      offenders,
      [
        'A UTC day was added where a day a person reads is meant.',
        '',
        'Decide which day it is, then use the function that says so:',
        '  - a rule, a sentence, a filename or a comparison against "today"  -> dateKeyInOperatingZone(...)',
        '    or todayInOperatingZone() from src/common/local-day.ts',
        '  - a bucket written and read by the same job in UTC            -> utcDayKey(...)',
        '',
        'If UTC really is right, add the file to ALLOWED in this spec with the reason a reader can argue with.',
        '',
        `Files that need deciding: ${offenders.join(', ')}`,
      ].join('\n'),
    ).toEqual([]);
  });

  it('no SQL window takes its day from Postgres while reading an operating-day column', () => {
    const offenders = sourceFiles('src')
      .map((path) => ({ path: path.replace(/\\/g, '/'), code: withoutComments(readFileSync(path, 'utf8')) }))
      .filter(({ code }) => SQL_DAY.test(code))
      .map(({ path }) => path)
      .filter((path) => !(path in SQL_DAY_ALLOWED));

    expect(
      offenders,
      [
        'A window in SQL took its day from Postgres, which is the UTC day.',
        '',
        'Decide which day the column was written on, then say so:',
        '  - rows the application writes on the operating day -> operatingDayAgo(n) or todayInOperatingZone()',
        '    from src/common/local-day.ts, passed into the query as a parameter',
        '  - a bucket written and read in UTC                 -> keep current_date, and add the file to',
        '    SQL_DAY_ALLOWED in this spec with the reason a reader can argue with',
        '',
        `Files that need deciding: ${offenders.join(', ')}`,
      ].join('\n'),
    ).toEqual([]);
  });

  it('the allowlist does not outlive the code it excuses', () => {
    // A stale exception is how a guard becomes a rubber stamp: the file changed, the reason did not.
    for (const path of Object.keys(ALLOWED)) {
      expect(PATTERN.test(readFileSync(path, 'utf8')), `${path} no longer has a UTC day, so drop its exception`).toBe(true);
    }
    for (const path of Object.keys(SQL_DAY_ALLOWED)) {
      expect(SQL_DAY.test(withoutComments(readFileSync(path, 'utf8'))), `${path} no longer reads current_date, so drop its exception`).toBe(true);
    }
  });
});
