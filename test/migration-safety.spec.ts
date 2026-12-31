import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KNOWN_SKIPPED } from '../src/db/migration-journal.js';

/**
 * Migrations stay additive, and a destructive one has to say so (drizzle/README.md, docs/deploy.md "Migrations").
 *
 * Two builds can serve at the same time during a deploy: the new container migrates and then serves while the old
 * one is still taking requests until it drains. A column dropped or renamed in that window breaks the build that is
 * still serving, and the failure lands on users rather than on the deploy. So a destructive statement is not banned -
 * sometimes it is the right change - but it cannot arrive silently: it is declared here with the reason and the
 * deploy it ships in, which is one line of friction in front of the person writing it and none in front of anyone
 * else.
 *
 * This file is the enforcement, and it sits beside the journal so the two are read together.
 */
const DESTRUCTIVE: { pattern: RegExp; why: string }[] = [
  { pattern: /\bdrop\s+column\b/i, why: 'drops a column' },
  { pattern: /\bdrop\s+table\b/i, why: 'drops a table' },
  { pattern: /\brename\s+(column|to)\b/i, why: 'renames something' },
  { pattern: /\balter\s+column\s+\S+\s+(type|set\s+not\s+null)/i, why: 'changes a column type or makes it required' },
];

/**
 * Destructive migrations that were reviewed and are allowed, with why and which deploy they belong to.
 *
 * Empty today, and that is the state to keep it in: a row here is a promise that the code which still reads the old
 * shape is already gone from production before this file runs.
 */
const DECLARED = new Map<string, string>([
  [
    '0146_campaign_code.sql',
    'Makes campaigns.code required, which is the one destructive statement in it. It ships in the same migration as the column and its default (`CMP-` plus a sequence), so a container still serving the previous build inserts a campaign without naming the column and the default fills it: there is no window in which the old build writes a null. Nothing is dropped or renamed, and the backfill runs before the constraint.',
  ],
  [
    '0124_drop_unused_columns.sql',
    'Drops eight columns that carry no data (brands.logo_url 0 of 5 rows, brand_member_events 0 rows, saved_filters 0 rows, settlement_statements 0 rows, withdrawal_method_fees 0 of 6). It ships in the deploy after #599, which is the build that stopped declaring them in src/db/schema/core.ts, so no container still serving selects them.',
  ],
]);

const dir = join(process.cwd(), 'drizzle');
const files = readdirSync(dir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

describe('migrations and the swap', () => {
  it('has no destructive statement that was not declared with a reason', () => {
    const undeclared: string[] = [];
    for (const file of files) {
      const sql = readFileSync(join(dir, file), 'utf8');
      // Comments are stripped first: a migration that explains why it is additive must not be read as destructive
      // because it says the word "drop" in a sentence.
      const bare = sql.replace(/--[^\n]*/g, '');
      for (const { pattern, why } of DESTRUCTIVE) {
        if (pattern.test(bare) && !DECLARED.has(file)) undeclared.push(`${file}: ${why}`);
      }
    }
    expect(
      undeclared,
      'a destructive migration must be declared in DECLARED with its reason and the deploy it ships in, because two ' +
        'builds can serve at once during a swap (docs/deploy.md, "A migration must only add")',
    ).toEqual([]);
  });

  it('keeps the declaration honest: anything declared is a migration that actually runs', () => {
    const journal = JSON.parse(readFileSync(join(process.cwd(), 'drizzle/meta/_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const journaled = new Set(journal.entries.map((entry) => `${entry.tag}.sql`));
    for (const file of DECLARED.keys()) {
      expect(journaled.has(file), `${file} is declared here but is not in the journal`).toBe(true);
    }
  });
});

/**
 * The runner compares timestamps, not file names.
 *
 * `drizzle/migrate` applies an entry only when its `when` is newer than the newest row in
 * `drizzle.__drizzle_migrations`, and it keeps no record of what it skipped. So an entry stamped below
 * something already applied is not delayed - it is skipped forever, and the deploy that skips it is green.
 * `0031` and `0052` are the two that happened (src/db/migration-journal.ts); on 2026-12-25 a change of mine
 * was one merge away from being the third, because `0121` landed on main with a `when` above the two entries
 * I had just added.
 *
 * Two assertions, both cheap and both without a database. The first needs nothing but this branch's journal.
 * The second needs main's, and says so rather than passing quietly when it cannot read it.
 */
type JournalEntry = { idx: number; when: number; tag: string };

const readJournal = (path: string): JournalEntry[] =>
  (JSON.parse(readFileSync(path, 'utf8')) as { entries: JournalEntry[] }).entries;

const numberIn = (tag: string): number => Number.parseInt(tag.slice(0, 4), 10);

const journalHere = readJournal(join(process.cwd(), 'drizzle/meta/_journal.json'));

describe('the journal moves in one direction', () => {
  it('has a when that strictly increases down the file', () => {
    // The known-skipped pair is out of order on purpose - that is what makes it a record - so it is filtered out
    // here for the same reason it is filtered out below.
    const known = new Set<string>(KNOWN_SKIPPED);
    const entries = journalHere.filter((entry) => !known.has(entry.tag));
    const outOfOrder = entries
      .slice(1)
      .filter((entry, index) => entry.when <= entries[index].when)
      .map((entry, index) => {
        const previous = entries[index];
        return `${entry.tag}: when ${entry.when} does not come after ${previous.tag} (${previous.when})`;
      });
    expect(
      outOfOrder,
      'an entry whose when is behind the entry before it is skipped by the runner, not delayed: it will never run',
    ).toEqual([]);
  });

  it('has a file number and a when that move together', () => {
    // The known-skipped pair are out of order on purpose, and src/db/migration-journal.ts keeps them that way.
    const known = new Set<string>(KNOWN_SKIPPED);
    const entries = journalHere.filter((entry) => !known.has(entry.tag));
    const byNumber = [...entries].sort((a, b) => numberIn(a.tag) - numberIn(b.tag));
    const byWhen = [...entries].sort((a, b) => a.when - b.when);
    expect(
      byNumber.map((entry) => entry.tag),
      'a file numbered above another but stamped below it is the trap: the number says it runs later and the runner decides by the stamp',
    ).toEqual(byWhen.map((entry) => entry.tag));
  });

  it('stamps every new entry above the highest when already on main', () => {
    const base = readBaseJournal();
    if (base === null) {
      // Not a silent pass: the assertion could not run, and saying so is the difference between a guard and a
      // green tick that means nothing.
      console.warn(
        'migration-safety: origin/main is not readable from this checkout, so the comparison against main was skipped; the two assertions above still ran',
      );
      return;
    }
    const highest = base.reduce((max, entry) => Math.max(max, entry.when), 0);
    const onMain = new Set(base.map((entry) => entry.tag));
    const added = journalHere.filter((entry) => !onMain.has(entry.tag));
    const stampedBelow = added.filter((entry) => entry.when <= highest).map((entry) => entry.tag);
    expect(
      stampedBelow,
      `these entries are stamped at or below the newest entry on main (${highest}), so the runner will skip them once main deploys`,
    ).toEqual([]);
  });
});

function readBaseJournal(): JournalEntry[] | null {
  for (const ref of ['origin/main', 'main']) {
    try {
      const raw = execFileSync('git', ['show', `${ref}:drizzle/meta/_journal.json`], {
        cwd: process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return (JSON.parse(raw) as { entries: JournalEntry[] }).entries;
    } catch {
      continue;
    }
  }
  return null;
}
