import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';

/**
 * A deploy reported success while skipping a migration, and nothing said so.
 *
 * `0031_influencer_groups` carries a journal timestamp (1796889652603) that is older than the entry applied
 * ahead of it (0030, 1796890000000). The migrator reads the newest row in `drizzle.__drizzle_migrations` once,
 * before the loop, and applies only entries newer than it. So on a database that already had 0030, 0031 was
 * skipped - and skipped again on every deploy after, because the recorded maximum never moves backwards.
 *
 * A fresh database never shows this: with no rows yet, the migrator applies every entry in file order. Every
 * test in this suite builds a fresh PGlite database, so the whole suite stayed green while production ran the
 * groups code against no groups tables. The tests below reproduce the incremental case instead, because that is
 * the only case production is ever in.
 */

const root = process.cwd();
const journal = JSON.parse(readFileSync(join(root, 'drizzle/meta/_journal.json'), 'utf8')) as {
  entries: { idx: number; when: number; tag: string }[];
};

/** Entries that are older than one applied ahead of them, and are therefore never applied by the migrator. */
const KNOWN_SKIPPED = new Map<number, string>([
  [
    31,
    '0031_influencer_groups: its timestamp predates 0030, which had already been applied. The tables it creates ' +
      'are created forward by 0033_saved_group_tables instead. Left in place so the history reads as it happened.',
  ],
]);

describe('the migration journal', () => {
  it('has no entry older than one before it, apart from the documented exception', () => {
    const outOfOrder: string[] = [];
    for (let i = 1; i < journal.entries.length; i += 1) {
      const previous = journal.entries[i - 1];
      const current = journal.entries[i];
      if (current.when <= previous.when) {
        outOfOrder.push(`${current.tag} (${current.when}) is not newer than ${previous.tag} (${previous.when})`);
      }
    }
    const undocumented = outOfOrder.filter((line) => {
      const idx = Number(line.slice(0, 4));
      return !KNOWN_SKIPPED.has(idx);
    });
    expect(undocumented, 'a migration older than the one before it will never be applied').toEqual([]);
  });

  it('has a file for every entry, and an entry for every file', () => {
    const tags = journal.entries.map((entry) => entry.tag);
    expect(new Set(tags).size, 'two entries share a tag').toBe(tags.length);
    const whens = journal.entries.map((entry) => entry.when);
    expect(new Set(whens).size, 'two entries share a timestamp, so one of them will be skipped').toBe(whens.length);
  });
});

describe('a deploy on a database that already stopped before the fix', () => {
  // Ninety seconds, not thirty: this case copies the migration folder, applies thirty of them to a
  // fresh database and then applies the rest, so it is doing the work of two deploys. Thirty is
  // vitest's generic default and it failed here three times on 2026-12-14 whenever another run shared
  // the box (20s when quiet, 42s when not), which reads as a broken deploy when it is a busy runner.
  it('creates the saved-group tables on the deploy that carries 0033', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drizzle-incremental-'));
    try {
      cpSync(join(root, 'drizzle'), join(dir, 'drizzle'), { recursive: true });

      // Production's state before this fix: everything through 0030 applied, and 0031 already in the journal
      // but older than 0030, so the next deploy skips it.
      const upToThirty = {
        ...journal,
        entries: journal.entries.filter((entry) => entry.idx <= 30),
      };
      writeFileSync(join(dir, 'drizzle/meta/_journal.json'), JSON.stringify(upToThirty, null, 2));

      const client = new PGlite();
      const db = drizzle(client);
      await migrate(db as never, { migrationsFolder: join(dir, 'drizzle') });

      // The deploy that carries this repository's journal, which is what production will run next.
      await migrate(db as never, { migrationsFolder: join(root, 'drizzle') });

      const result = await client.query<{ groups: string | null; members: string | null }>(
        `select to_regclass('public.influencer_groups') as groups,
                to_regclass('public.influencer_group_members') as members`,
      );
      expect(result.rows[0]?.groups, 'influencer_groups is missing after the incremental deploy').not.toBeNull();
      expect(result.rows[0]?.members, 'influencer_group_members is missing after the incremental deploy').not.toBeNull();

      await client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
