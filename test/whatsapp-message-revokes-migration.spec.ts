import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';

/**
 * The migration for a message the sender took back, on a table that already has messages in it.
 *
 * Kept in its own file because it stands up a database at the journal before 0148 and then runs the migration
 * against rows that exist - the check that matters, since an empty-database pass proves nothing about the ALTER,
 * the new table or the check constraint on a live table.
 */
const MIGRATION = './drizzle/0148_whatsapp_message_revokes.sql';
const LINE = '201000000000';
const JID = '201000000001@s.whatsapp.net';

describe('migration 0148 on a table that already has messages', () => {
  it('adds the revoke columns and the record table without touching the rows it finds', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'drizzle-0148-'));
    cpSync('./drizzle', folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((entry) => entry.idx !== 148);
    writeFileSync(journalPath, JSON.stringify(journal));
    rmSync(join(folder, '0148_whatsapp_message_revokes.sql'));

    const client = new PGlite();
    try {
      await migrate(drizzle(client, { schema }) as never, { migrationsFolder: folder });
      await client.exec(
        `INSERT INTO whatsapp_messages (line_number, conversation_jid, provider_message_id, direction, body, sent_at)
         VALUES ('${LINE}', '${JID}', 'wamid.BEFORE.REVOKE', 'INBOUND', 'a message nobody took back', now())`,
      );

      for (const statement of readFileSync(MIGRATION, 'utf8').split('--> statement-breakpoint')) {
        await client.exec(statement);
      }

      const row = (
        await client.query<{ body: string; revoked_at: string | null; revoked_by: string | null }>(
          `SELECT body, revoked_at, revoked_by FROM whatsapp_messages WHERE provider_message_id = 'wamid.BEFORE.REVOKE'`,
        )
      ).rows[0]!;
      expect(row.body).toBe('a message nobody took back');
      expect(row.revoked_at).toBeNull();
      expect(row.revoked_by).toBeNull();

      const messageId = (
        await client.query<{ id: string }>(`SELECT id FROM whatsapp_messages WHERE provider_message_id = 'wamid.BEFORE.REVOKE'`)
      ).rows[0]!.id;
      await client.exec(
        `INSERT INTO whatsapp_message_revokes (message_id, provider_message_id, line_number, revoked_at, revoked_by)
         VALUES ('${messageId}', 'wamid.BEFORE.REVOKE', '${LINE}', now(), 'SENDER')`,
      );
      await client.exec(
        `INSERT INTO whatsapp_message_revokes (message_id, provider_message_id, line_number, revoked_at, revoked_by)
         VALUES (NULL, 'wamid.NEVER.SEEN', '${LINE}', now(), 'SENDER')`,
      );
      expect((await client.query(`SELECT count(*)::int AS n FROM whatsapp_message_revokes`)).rows[0]).toEqual({ n: 2 });

      // The pair rule lives in the database, not in a reader: a revoke with no author is half a fact. The test
      // asserts the constraint landed rather than that an UPDATE is refused, because PGlite does not enforce
      // CHECK constraints on UPDATE (measured: a bare `revoked_at = now()` succeeds here and is refused by
      // Postgres). What keeps the pair honest in practice is that the service writes both columns in one
      // statement - `recordRevoke` - and the constraint is the backstop on the database that runs it.
      const constraint = await client.query(
        `SELECT conname FROM pg_constraint WHERE conname = 'whatsapp_messages_revoke_ck'`,
      );
      expect(constraint.rows).toHaveLength(1);
    } finally {
      await client.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 120_000);
});

