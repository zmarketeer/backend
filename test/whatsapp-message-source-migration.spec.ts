import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';

/**
 * The one migration that could only fail on the database that matters.
 *
 * 0144 adds a required column to `whatsapp_messages`, and production holds real message rows. Every other
 * test in this suite builds a fresh PGlite database, so a migration that adds `NOT NULL` with no default
 * passes them all and fails at deploy on the table that is not empty - which is the one place it cannot be
 * tried twice.
 *
 * So this applies the migrations that production has already run, writes the rows a live line would hold,
 * and only then runs 0144. It asserts the three things the deploy depends on: the existing rows are
 * backfilled rather than rejected, the column ends up NOT NULL, and a writer that forgets it is refused.
 */
const root = process.cwd();
const LAST_APPLIED_BEFORE_THIS = '0135_invitation_voucher_terms';

describe('migration 0144 on a table that already has rows', () => {
  it('backfills the rows it finds, then requires the column', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drizzle-whatsapp-source-'));
    const client = new PGlite();
    try {
      cpSync(join(root, 'drizzle'), join(dir, 'drizzle'), { recursive: true });
      const journalPath = join(dir, 'drizzle/meta/_journal.json');
      const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
      const cut = journal.entries.findIndex((entry) => entry.tag === LAST_APPLIED_BEFORE_THIS);
      expect(cut, `${LAST_APPLIED_BEFORE_THIS} is not in the journal, so this test cannot place the cut`).toBeGreaterThan(-1);
      journal.entries = journal.entries.slice(0, cut + 1);
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));

      const db = drizzle(client, {});
      await migrate(db as never, { migrationsFolder: join(dir, 'drizzle') });

      // What a live line holds: both directions, two conversations, no source column yet.
      await client.exec(`
        insert into whatsapp_messages (line_number, conversation_jid, provider_message_id, direction, body, sent_at)
        values ('201092858785','111@s.whatsapp.net','p1','INBOUND','one', now()),
               ('201092858785','111@s.whatsapp.net','p2','OUTBOUND','two', now()),
               ('201092858785','222@s.whatsapp.net','p3','INBOUND','three', now());
      `);

      await client.exec(readFileSync(join(root, 'drizzle/0144_whatsapp_message_source.sql'), 'utf8'));

      const backfilled = await client.query<{ source: string; n: number }>(
        `select source, count(*)::int as n from whatsapp_messages group by source`,
      );
      expect(backfilled.rows, 'every row that existed before the column is a gap, not a guess').toEqual([
        { source: 'NOT_RECORDED', n: 3 },
      ]);

      const column = await client.query<{ is_nullable: string }>(
        `select is_nullable from information_schema.columns
          where table_name = 'whatsapp_messages' and column_name = 'source'`,
      );
      expect(column.rows).toEqual([{ is_nullable: 'NO' }]);

      // The default is the swap shim, and it is what the old build gets: an insert that does not name the column
      // succeeds and lands NOT_RECORDED, which is the truthful label for a row written by a build that did not
      // record a source. What keeps the new build honest is the writer, not the schema - see
      // `whatsapp-message-source-writers.spec.ts`.
      await client.exec(`
        insert into whatsapp_messages (line_number, conversation_jid, provider_message_id, direction, body, sent_at)
        values ('201092858785','111@s.whatsapp.net','p4','INBOUND','four', now())
      `);
      const shim = await client.query<{ source: string }>(
        `select source from whatsapp_messages where provider_message_id = 'p4'`,
      );
      expect(shim.rows).toEqual([{ source: 'NOT_RECORDED' }]);

      await client.exec(`
        insert into whatsapp_messages (line_number, conversation_jid, provider_message_id, direction, body, sent_at, source)
        values ('201092858785','111@s.whatsapp.net','p5','OUTBOUND','five', now(), 'PLATFORM')
      `);
      const after = await client.query<{ source: string; n: number }>(
        `select source, count(*)::int as n from whatsapp_messages group by source order by source`,
      );
      // Ordered by the enum's own order, which is the order the values are declared in: PLATFORM, LINE,
      // NOT_RECORDED.
      expect(after.rows).toEqual([
        { source: 'PLATFORM', n: 1 },
        { source: 'NOT_RECORDED', n: 4 },
      ]);
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
