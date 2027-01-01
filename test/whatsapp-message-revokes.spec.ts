import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import { createTestDb } from './db-fixtures.js';
import { revokeIn, WhatsAppMessagesService } from '../src/modules/whatsapp/whatsapp-messages.service.js';
import { WhatsAppConversationsService } from '../src/modules/whatsapp/whatsapp-conversations.service.js';

/**
 * A message the sender took back.
 *
 * The rule the card sets has two halves and both are tested here: the message stays in the thread, with when it
 * was taken back and by whom, and its words stop being served. The second half is the one that matters for a
 * support console - a screen that keeps showing withdrawn words is showing something their author deleted.
 *
 * The distinction the code has to keep is between not serving a body and not having one: an empty body with no
 * `revokedAt` is a message that really was empty, so the marker has to travel with the row.
 */
const LINE = '201000000000';
const JID = '201000000001@s.whatsapp.net';

describe('the revoke envelope the library hands over', () => {
  const revoke = (id = 'wamid.1', type: number | string = 0) => ({
    message: { protocolMessage: { key: { id }, type, timestampMs: 1_798_000_000_000 } },
  });

  it('reads the message that was taken back, and when', () => {
    const parsed = revokeIn(revoke());
    expect(parsed).not.toBeNull();
    expect(parsed!.providerMessageId).toBe('wamid.1');
    expect(parsed!.revokedBy).toBe('SENDER');
    expect(parsed!.revokedAt.toISOString()).toBe(new Date(1_798_000_000_000).toISOString());
  });

  it('is not confused by an edit, a receipt, or a revoke with no message named', () => {
    expect(
      revokeIn({ message: { protocolMessage: { key: { id: 'wamid.2' }, type: 14, editedMessage: { conversation: 'x' } } } }),
    ).toBeNull();
    expect(revokeIn({ status: 3, message: null })).toBeNull();
    expect(revokeIn(revoke('wamid.3', 3))).toBeNull();
    expect(revokeIn({ message: { protocolMessage: { type: 0 } } })).toBeNull();
  });
});

describe('recording a revoke', () => {
  const db = createTestDb();

  afterAll(async () => {
    await (await db).close();
  });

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

  it('marks the message, keeps the row, and records who took it back', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const row = await storedMessage(service, 'wamid.REVOKE.1', 'words that will be withdrawn');

    const outcome = await service.recordRevoke(LINE, {
      providerMessageId: 'wamid.REVOKE.1',
      revokedAt: new Date('2026-12-29T18:10:00Z'),
      revokedBy: 'SENDER',
    });
    expect(outcome).toBe('revoked');

    const [after] = await (await db).db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.id, row.id));
    expect(after!.revokedAt?.toISOString()).toBe('2026-12-29T18:10:00.000Z');
    expect(after!.revokedBy).toBe('SENDER');
    // The row is still there: the thread must be able to say a message was taken back.
    expect(after!.body).toBe('words that will be withdrawn');

    const records = await (await db).db
      .select()
      .from(schema.whatsappMessageRevokes)
      .where(eq(schema.whatsappMessageRevokes.messageId, row.id));
    expect(records).toHaveLength(1);
    expect(records[0]!.revokedBy).toBe('SENDER');
  });

  it('does not move the moment of a revoke when a second one arrives', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const row = await storedMessage(service, 'wamid.REVOKE.2', 'said once');
    await service.recordRevoke(LINE, {
      providerMessageId: 'wamid.REVOKE.2',
      revokedAt: new Date('2026-12-29T18:11:00Z'),
      revokedBy: 'SENDER',
    });
    await service.recordRevoke(LINE, {
      providerMessageId: 'wamid.REVOKE.2',
      revokedAt: new Date('2026-12-29T18:12:00Z'),
      revokedBy: 'SENDER',
    });
    const [after] = await (await db).db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.id, row.id));
    expect(after!.revokedAt?.toISOString()).toBe('2026-12-29T18:11:00.000Z');
  });

  it('keeps a revoke for a message it never stored, rather than dropping the fact', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const outcome = await service.recordRevoke(LINE, {
      providerMessageId: 'wamid.REVOKE.ORPHAN',
      revokedAt: new Date('2026-12-29T18:13:00Z'),
      revokedBy: 'SENDER',
    });
    expect(outcome).toBe('unknown');
    const [record] = await (await db).db
      .select()
      .from(schema.whatsappMessageRevokes)
      .where(eq(schema.whatsappMessageRevokes.providerMessageId, 'wamid.REVOKE.ORPHAN'));
    expect(record!.messageId).toBeNull();
    expect(record!.revokedBy).toBe('SENDER');
  });

  it('stores a message that arrives after its revoke already revoked, and never serves its words', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const conversations = new WhatsAppConversationsService((await db).db, {} as never);

    // The revoke first: the socket was down when the message came in, or the two crossed on the wire.
    const outcome = await service.recordRevoke(LINE, {
      providerMessageId: 'wamid.REVOKE.CROSSED',
      revokedAt: new Date('2026-12-29T18:15:00Z'),
      revokedBy: 'SENDER',
    });
    expect(outcome).toBe('unknown');

    // Then the message itself, as a redelivery would bring it.
    await storedMessage(service, 'wamid.REVOKE.CROSSED', 'words that were already taken back');

    const [row] = await (await db).db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.providerMessageId, 'wamid.REVOKE.CROSSED'));
    // Stored already marked: the record was honoured at insert, not left beside a message we serve in full.
    expect(row!.revokedAt?.toISOString()).toBe('2026-12-29T18:15:00.000Z');
    expect(row!.revokedBy).toBe('SENDER');

    // The record now names the message instead of sitting there as an orphan.
    const [record] = await (await db).db
      .select()
      .from(schema.whatsappMessageRevokes)
      .where(eq(schema.whatsappMessageRevokes.providerMessageId, 'wamid.REVOKE.CROSSED'));
    expect(record!.messageId).toBe(row!.id);

    // And the thread serves no words for it.
    const thread = await conversations.messages(LINE, JID);
    const crossed = thread.find((message) => message.providerMessageId === 'wamid.REVOKE.CROSSED');
    expect(crossed!.body).toBe('');
    expect(crossed!.revokedAt?.toISOString()).toBe('2026-12-29T18:15:00.000Z');
  });

  it('stops serving the words while the thread still shows the message and says it was revoked', async () => {
    const service = new WhatsAppMessagesService((await db).db);
    const conversations = new WhatsAppConversationsService((await db).db, {} as never);
    const row = await storedMessage(service, 'wamid.REVOKE.READ', 'words the console must not show');
    await service.recordRevoke(LINE, {
      providerMessageId: 'wamid.REVOKE.READ',
      revokedAt: new Date('2026-12-29T18:14:00Z'),
      revokedBy: 'SENDER',
    });

    const thread = await conversations.messages(LINE, JID);
    const revoked = thread.find((message) => message.providerMessageId === 'wamid.REVOKE.READ');
    // Present, marked, and empty - not missing, and not an empty message that looks like a real one.
    expect(revoked).toBeDefined();
    expect(revoked!.body).toBe('');
    expect(revoked!.revokedAt?.toISOString()).toBe('2026-12-29T18:14:00.000Z');
    expect(revoked!.revokedBy).toBe('SENDER');
    expect(revoked!.id).toBe(row.id);

    const list = await conversations.list(LINE);
    const conversation = list.find((entry) => entry.conversationJid === JID);
    expect(conversation!.lastBody).toBe('');
  });
});
