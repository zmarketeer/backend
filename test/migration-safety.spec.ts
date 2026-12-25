import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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
