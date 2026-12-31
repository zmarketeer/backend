import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../src/db/schema/index.js';
import { createTestDb } from './db-fixtures.js';
import { toMessageRow, WhatsAppMessagesService } from '../src/modules/whatsapp/whatsapp-messages.service.js';

/**
 * Who wrote a message and how far it got, asserted on the writers rather than on the schema.
 *
 * The migration adds `source` with a default of NOT_RECORDED, and that default is a compatibility shim for the old
 * container still inserting during a deploy swap - not a place for the current build to hide. A test that passed
 * because the column has a default would prove the schema and not the writer, so these tests go at the two places
 * that write: the payload-to-row rule and the outbound path. If somebody adds a third writer and forgets the
 * column, the row lands NOT_RECORDED and this file is where it shows up.
 */
const LINE = '201000000000';
const JID = '201000000001@s.whatsapp.net';

describe('the source every writer names', () => {
  it('reads LINE off the payload rule for every shape a message arrives in', () => {
    const shapes: Record<string, unknown>[] = [
      { conversation: 'a sentence' },
      { extendedTextMessage: { text: 'a reply' } },
      { imageMessage: { mimetype: 'image/jpeg', caption: 'a caption' } },
      { documentMessage: { mimetype: 'application/pdf', fileName: 'lease.pdf' } },
      { audioMessage: { mimetype: 'audio/ogg' } },
    ];
    for (const message of shapes) {
      const row = toMessageRow(LINE, {
        key: { id: `wamid.${Object.keys(message)[0]}`, remoteJid: JID, fromMe: false },
        messageTimestamp: 1_798_000_000,
        message,
      });
      expect(row, `${Object.keys(message)[0]} produced no row at all`).not.toBeNull();
      // Named, not defaulted: the rule that turns a payload into a row always says where the message came from.
      expect(row!.source).toBe('LINE');
    }
  });

  it('writes LINE and PLATFORM through the store, and never the shim', async () => {
    const db = await createTestDb();
    try {
      const service = new WhatsAppMessagesService(db.db);
      await service.recordInbound(LINE, {
        key: { id: 'wamid.IN', remoteJid: JID, fromMe: false },
        messageTimestamp: 1_798_000_000,
        message: { conversation: 'from the line' },
      });
      await service.recordOutbound({
        lineNumber: LINE,
        conversationJid: JID,
        providerMessageId: 'wamid.OUT',
        body: 'from the console',
      });

      const rows = await db.db.select().from(schema.whatsappMessages);
      const sources = Object.fromEntries(rows.map((row) => [row.providerMessageId, row.source]));
      expect(sources).toEqual({ 'wamid.IN': 'LINE', 'wamid.OUT': 'PLATFORM' });

      // The same rule for the delivery status: both writers state what they know, and neither leans on the
      // column's default. An inbound message has arrived, so it is RECEIVED; a send the provider accepted is SENT.
      const statuses = Object.fromEntries(rows.map((row) => [row.providerMessageId, row.deliveryStatus]));
      expect(statuses).toEqual({ 'wamid.IN': 'RECEIVED', 'wamid.OUT': 'SENT' });

      // The shim value is reachable only by a writer that does not name the column, which is the old build and
      // nothing in this one.
      const shim = await db.db
        .select()
        .from(schema.whatsappMessages)
        .where(eq(schema.whatsappMessages.source, 'NOT_RECORDED'));
      expect(shim).toEqual([]);
      const statusShim = await db.db
        .select()
        .from(schema.whatsappMessages)
        .where(eq(schema.whatsappMessages.deliveryStatus, 'NOT_RECORDED'));
      expect(statusShim).toEqual([]);
    } finally {
      await db.close();
    }
  }, 120_000);
});
