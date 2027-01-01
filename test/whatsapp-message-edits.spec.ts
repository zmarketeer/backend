import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import { createTestDb } from './db-fixtures.js';
import { editIn, WhatsAppMessagesService } from '../src/modules/whatsapp/whatsapp-messages.service.js';

/**
 * Edits, and the record of what a message said before.
 *
 * The rule the card sets is that a thread must be able to say what changed, not just what the message says now.
 * These are the two halves of that: the migration has to land on a table that already has messages in it, and the
 * store has to keep every step of a message edited more than once.
 *
 * A single `previous_body` column would pass the first test and fail the third edit, which is why the history is
 * its own table and why there is a test that edits the same message twice.
 */
const MIGRATION = './drizzle/0147_whatsapp_message_edits.sql';
const LINE = '201000000000';
const JID = '201000000001@s.whatsapp.net';

describe('migration 0147 on a table that already has messages', () => {
  it('adds the column and the table without touching the rows it finds, and those rows read as never edited', async () => {
    // The database as production looks before this migration: every entry in the journal except this one.
    const folder = mkdtempSync(join(tmpdir(), 'drizzle-0147-'));
    cpSync('./drizzle', folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((entry) => entry.idx !== 147);
    writeFileSync(journalPath, JSON.stringify(journal));
    rmSync(join(folder, '0147_whatsapp_message_edits.sql'));

    const client = new PGlite();
    try {
      await migrate(drizzle(client, { schema }) as never, { migrationsFolder: folder });
      // A message written before the migration existed. This is the row the migration must not damage.
      await client.exec(
        `INSERT INTO whatsapp_messages (line_number, conversation_jid, provider_message_id, direction, body, sent_at)
         VALUES ('${LINE}', '${JID}', 'wamid.BEFORE', 'INBOUND', 'what she first said', now())`,
      );

      for (const statement of readFileSync(MIGRATION, 'utf8').split('--> statement-breakpoint')) {
        await client.exec(statement);
      }

      const row = (
        await client.query<{ body: string; edited_at: string | null }>(
          `SELECT body, edited_at FROM whatsapp_messages WHERE provider_message_id = 'wamid.BEFORE'`,
        )
      ).rows[0]!;
      // The row survived, its words are untouched, and it reads as never edited - which is what it is.
      expect(row.body).toBe('what she first said');
      expect(row.edited_at).toBeNull();

      // The new table takes both shapes: an edit of a message we have, and an orphan for one we do not.
      const messageId = (
        await client.query<{ id: string }>(`SELECT id FROM whatsapp_messages WHERE provider_message_id = 'wamid.BEFORE'`)
      ).rows[0]!.id;
      await client.exec(
        `INSERT INTO whatsapp_message_edits (message_id, provider_message_id, line_number, previous_body, new_body, edited_at)
         VALUES ('${messageId}', 'wamid.BEFORE', '${LINE}', 'what she first said', 'what she meant', now())`,
      );
      await client.exec(
        `INSERT INTO whatsapp_message_edits (message_id, provider_message_id, line_number, new_body, edited_at)
         VALUES (NULL, 'wamid.NEVER.SEEN', '${LINE}', 'edited while we were down', now())`,
      );
      const edits = (
        await client.query<{ message_id: string | null; previous_body: string | null }>(
          `SELECT message_id, previous_body FROM whatsapp_message_edits ORDER BY edited_at`,
        )
      ).rows;
      expect(edits).toHaveLength(2);
      expect(edits[0]!.message_id).toBe(messageId);
      // The orphan has no parent and no previous text, because there is none here to keep.
      expect(edits[1]!.message_id).toBeNull();
      expect(edits[1]!.previous_body).toBeNull();
    } finally {
      await client.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('the edit envelope the library hands over', () => {
  const envelope = (editedMessage: Record<string, unknown>, id = 'wamid.1') => ({
    message: { protocolMessage: { key: { id }, editedMessage, timestampMs: 1_798_000_000_000, type: 14 } },
  });

  it('reads the new words and the time WhatsApp gave', () => {
    const edit = editIn(envelope({ conversation: 'the corrected sentence' }));
    expect(edit).not.toBeNull();
    expect(edit!.providerMessageId).toBe('wamid.1');
    expect(edit!.body).toBe('the corrected sentence');
    expect(edit!.editedAt.toISOString()).toBe(new Date(1_798_000_000_000).toISOString());
  });

  it('reads a caption edit on a photo', () => {
    const edit = editIn(envelope({ imageMessage: { mimetype: 'image/jpeg', caption: 'a better caption' } }));
    expect(edit!.body).toBe('a better caption');
    expect(edit!.caption).toBe('a better caption');
  });

  it('is not confused by the other updates that arrive in the same event', () => {
    // A delivery receipt: no protocol message, so not an edit, and it must not be written as one.
    expect(editIn({ status: 3, message: null })).toBeNull();
    // An envelope with no key has no message it could belong to.
    expect(editIn({ message: { protocolMessage: { editedMessage: { conversation: 'x' } } } })).toBeNull();
    // An edit carrying nothing at all is not a change this store can record without inventing what it said.
    expect(editIn({ message: { protocolMessage: { key: { id: 'wamid.2' }, editedMessage: {} } } })).toBeNull();
  });
});

describe('recording an edit', () => {
  const db = createTestDb();

  afterAll(async () => {
    await (await db).close();
  });

  /** One stored message, as the socket would have written it. */
  async function storedMessage(service: WhatsAppMessagesService, providerMessageId: string, body: string) {
    await service.recordInbound(LINE, {
      key: { id: providerMessageId, remoteJid: JID, fromMe: false },
      messageTimestamp: 1_798_000_000,
      message: { conversation: body },
    });
    const [row] = await (await db).db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.providerMessageId, providerMessageId));
    return row!;
  }

  it('keeps what the message said, and moves the message to what it says now', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const row = await storedMessage(service, 'wamid.EDIT.1', 'the first version');

    const outcome = await service.recordEdit(LINE, {
      providerMessageId: 'wamid.EDIT.1',
      body: 'the second version',
      caption: null,
      editedAt: new Date('2026-12-29T18:00:00Z'),
    });
    expect(outcome).toBe('stored');

    const [after] = await (await db).db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.id, row.id));
    expect(after!.body).toBe('the second version');
    expect(after!.editedAt?.toISOString()).toBe('2026-12-29T18:00:00.000Z');

    const edits = await (await db).db
      .select()
      .from(schema.whatsappMessageEdits)
      .where(eq(schema.whatsappMessageEdits.messageId, row.id));
    expect(edits).toHaveLength(1);
    expect(edits[0]!.previousBody).toBe('the first version');
    expect(edits[0]!.newBody).toBe('the second version');
  });

  it('keeps every step when a message is edited twice, which one column could not', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const row = await storedMessage(service, 'wamid.EDIT.2', 'version one');

    await service.recordEdit(LINE, {
      providerMessageId: 'wamid.EDIT.2',
      body: 'version two',
      caption: null,
      editedAt: new Date('2026-12-29T18:01:00Z'),
    });
    await service.recordEdit(LINE, {
      providerMessageId: 'wamid.EDIT.2',
      body: 'version three',
      caption: null,
      editedAt: new Date('2026-12-29T18:02:00Z'),
    });

    const edits = await (await db).db
      .select()
      .from(schema.whatsappMessageEdits)
      .where(eq(schema.whatsappMessageEdits.messageId, row.id))
      .orderBy(schema.whatsappMessageEdits.editedAt);
    expect(edits.map((edit) => [edit.previousBody, edit.newBody])).toEqual([
      ['version one', 'version two'],
      ['version two', 'version three'],
    ]);
    const [after] = await (await db).db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.id, row.id));
    expect(after!.body).toBe('version three');
  });

  it('records an edit for a message it never stored, rather than dropping it', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const outcome = await service.recordEdit(LINE, {
      providerMessageId: 'wamid.NEVER.STORED',
      body: 'edited while the socket was down',
      caption: null,
      editedAt: new Date('2026-12-29T18:03:00Z'),
    });
    expect(outcome).toBe('orphan');

    const [orphan] = await (await db).db
      .select()
      .from(schema.whatsappMessageEdits)
      .where(eq(schema.whatsappMessageEdits.providerMessageId, 'wamid.NEVER.STORED'));
    expect(orphan!.messageId).toBeNull();
    expect(orphan!.previousBody).toBeNull();
    expect(orphan!.newBody).toBe('edited while the socket was down');
    // Nothing was invented into the message table either.
    const rows = await (await db).db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.providerMessageId, 'wamid.NEVER.STORED'));
    expect(rows[0]!.count).toBe(0);
  });
});
