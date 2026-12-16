import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';

/**
 * A migration must not assume a table is there.
 *
 * On 2026-12-15 the deploy of `0074_scraping_accounts` ran `alter table "social_key_cooldowns" add column`
 * on a production database that did not have that table. `0052` creates it and is recorded as applied
 * there, so the journal said the table existed and the database disagreed. Postgres raised 42P01, the
 * migrator stops the container on a failed migration, and the platform answered 503 for 45 minutes. CI
 * was green throughout.
 *
 * Two checks people reach for do not close this, and it is worth writing down why:
 *
 * - The empty-database run does not: `0052` creates the tables in the test, so `0074` finds them.
 * - Running the new set on top of the previous release's schema does not either: the previous release's
 *   own migrations create them, so the upgrade passes while production fails.
 *
 * The journal is not evidence about the database. So the rule is about the migration text instead: a
 * migration added from now on may not touch a table on the assumption that it exists. It either creates
 * the table if it is missing, or guards the statement with `to_regclass`. Older migrations are
 * grandfathered - they already ran - and the baseline below records where the rule starts.
 *
 * The second test is the positive control: the checker is run against the exact statement that took
 * production down, and must reject it. Without that, a checker that quietly stopped matching anything
 * would keep passing.
 */

const root = process.cwd();
const journal = JSON.parse(readFileSync(join(root, 'drizzle/meta/_journal.json'), 'utf8')) as {
  entries: { idx: number; when: number; tag: string }[];
};

/** Entries at or below this index ran before the rule existed and are not held to it. */
const BASELINE_IDX = 75; // 0075_scraping_pools, the last migration before the outage of 2026-12-15

type Touch = { label: string; table: string };

const TOUCHES: { pattern: RegExp; label: string }[] = [
  { pattern: /\balter\s+table\s+(?:if\s+exists\s+)?"?([a-z0-9_]+)"?/gi, label: 'alter table' },
  { pattern: /\binsert\s+into\s+"?([a-z0-9_]+)"?/gi, label: 'insert into' },
  { pattern: /\bupdate\s+"?([a-z0-9_]+)"?\s+set\b/gi, label: 'update' },
  { pattern: /\bdelete\s+from\s+"?([a-z0-9_]+)"?/gi, label: 'delete from' },
  { pattern: /\bcreate\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?"?[a-z0-9_]+"?\s+on\s+"?([a-z0-9_]+)"?/gi, label: 'create index on' },
];

/** Comments are prose about the migration, not the migration: one says "ALTER TABLE with both actions". */
function stripComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
}

function guardedFor(sql: string, table: string): boolean {
  const lowered = sql.toLowerCase();
  return (
    lowered.includes(`to_regclass('public.${table}')`) ||
    lowered.includes(`to_regclass('${table}')`) ||
    lowered.includes(`create table if not exists "${table}"`) ||
    lowered.includes(`create table if not exists ${table}`)
  );
}

/** Statements that touch a table this file does not guard for. */
export function unguardedTouches(sql: string): Touch[] {
  const body = stripComments(sql);
  const found: Touch[] = [];
  for (const { pattern, label } of TOUCHES) {
    for (const match of body.matchAll(pattern)) {
      const table = match[1].toLowerCase();
      if (guardedFor(body, table)) continue;
      found.push({ label, table });
    }
  }
  return found;
}

describe('a migration added from now on does not assume a table is there', () => {
  it('holds for every entry above the baseline', () => {
    const failures: string[] = [];
    for (const entry of journal.entries.filter((e) => e.idx > BASELINE_IDX).sort((a, b) => a.idx - b.idx)) {
      const sql = stripComments(readFileSync(join(root, 'drizzle', `${entry.tag}.sql`), 'utf8'));
      for (const touch of unguardedTouches(sql)) {
        failures.push(
          `${entry.tag}: ${touch.label} "${touch.table}" assumes the table exists. Production's schema does not ` +
            `have to match the journal - that is how 0074 stopped the container - so create it if missing or guard ` +
            `with to_regclass.`,
        );
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('rejects the statement that took production down, so the check is not vacuous', () => {
    // The pre-fix 0074, verbatim in shape: an ALTER on a table this migration never creates or guards.
    const beforeTheFix = `ALTER TABLE "social_key_cooldowns" ADD COLUMN IF NOT EXISTS "detail" text;`;
    expect(unguardedTouches(beforeTheFix)).toEqual([{ label: 'alter table', table: 'social_key_cooldowns' }]);

    // And the shape that replaced it is accepted: created if missing, altered when present.
    const afterTheFix = `
      DO $$
      BEGIN
        IF to_regclass('public.social_key_cooldowns') IS NULL THEN
          CREATE TABLE "social_key_cooldowns" ("key_id" text PRIMARY KEY NOT NULL);
        ELSE
          ALTER TABLE "social_key_cooldowns" ADD COLUMN IF NOT EXISTS "detail" text;
        END IF;
      END $$;`;
    expect(unguardedTouches(afterTheFix)).toEqual([]);
  });
});

describe('the whole journal applies twice', () => {
  /**
   * The second run is the state every real deploy is in: a database that already has the schema. A
   * migration that is not idempotent fails there, and nothing else in this suite runs it twice.
   */
  it('applies, then applies again without error', async () => {
    const client = new PGlite();
    const db = drizzle(client);
    await migrate(db as never, { migrationsFolder: join(root, 'drizzle') });
    await migrate(db as never, { migrationsFolder: join(root, 'drizzle') });
    const result = await client.query<{ count: string }>(
      `select count(*)::text as count from drizzle.__drizzle_migrations`,
    );
    expect(Number(result.rows[0]?.count)).toBe(journal.entries.length);
    await client.close();
  }, 90_000);
});
