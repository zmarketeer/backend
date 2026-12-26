import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDb, type TestDb } from './db-fixtures.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { WhatsAppMessagesService, toMessageRow } from '../src/modules/whatsapp/whatsapp-messages.service.js';
import { WhatsAppSocket, type WhatsAppSocketLike } from '../src/modules/whatsapp/whatsapp-socket.js';
import { WhatsAppOutboxService } from '../src/modules/whatsapp/whatsapp-outbox.service.js';
import { WhatsAppAllowlist } from '../src/modules/whatsapp/whatsapp-allowlist.js';

/**
 * Messages, from the socket's event to the row a console would read.
 *
 * The unit under test is the wiring, not just the mapping: a store that works and is never called stores
 * nothing, which is exactly the state this work ends. So most of this file drives a real `WhatsAppSocket`
 * with a fake library socket, emits the same `messages.upsert` the library emits, and reads the database.
 *
 * The phone is fake and the database is real (PGlite), so every assertion below is about what was written.
 */
let ctx: TestDb;
let sessions: WhatsAppSessionService;
let messages: WhatsAppMessagesService;

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** The linked line every message in this file arrives on. Not the number in any other test. */
const LINE = '201000000000';
const CONTACT = '201111111111@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';

/** The console sends in this file go to these two, so the gate has to know them. */
process.env.WHATSAPP_ALLOWLIST = '201111111111,120363000000000000';

function fakePool() {
  let held = false;
  return {
    connect: async () => ({
      query: async (text: string) => {
        if (text.includes('pg_try_advisory_lock')) {
          if (held) return { rows: [{ ok: false }] };
          held = true;
          return { rows: [{ ok: true }] };
        }
        if (text.includes('pg_advisory_unlock')) {
          held = false;
          return { rows: [{ ok: true }] };
        }
        throw new Error(`unexpected query: ${text}`);
      },
      release: () => undefined,
    }),
  } as never;
}

function fakeSocket() {
  const handlers = new Map<string, (arg: never) => void>();
  const sent: { jid: string; text: string }[] = [];
  const socket: WhatsAppSocketLike = {
    ev: {
      on: (event, handler) => {
        handlers.set(event, handler);
        return undefined;
      },
    },
    logout: async () => undefined,
    end: () => undefined,
    // The library answers a send with the message it built, and the id in that answer is the row's identity.
    sendMessage: async (jid, content) => {
      sent.push({ jid, text: content.text });
      return { key: { id: `out-${sent.length}` } };
    },
  };
  return { socket, sent, emit: (event: string, arg: unknown) => handlers.get(event)?.(arg as never) };
}

/** A started socket whose library socket the test can drive. */
async function started(events: { event: string; detail?: Record<string, unknown> }[] = []) {
  const created: ReturnType<typeof fakeSocket>[] = [];
  const socket = new WhatsAppSocket({
    pool: fakePool(),
    sessions,
    messages,
    outbox: new WhatsAppOutboxService(ctx.db, WhatsAppAllowlist.fromConfig(`${CONTACT.replace(/\D/g, '')},${GROUP.replace(/\D/g, '')}`)),
    connect: () => {
      const next = fakeSocket();
      created.push(next);
      return next.socket;
    },
    qrToDataUrl: async (payload) => `data:${payload}`,
    heartbeatEveryMs: 60_000,
    pairPollMs: 60_000,
    sendPollMs: 60_000,
    reconnectDelaysMs: [1],
    log: (event, detail) => events.push({ event, detail }),
  });
  await socket.start();
  return { socket, library: created[0]! };
}

beforeAll(async () => {
  ctx = await createTestDb();
  sessions = new WhatsAppSessionService(ctx.db);
  messages = new WhatsAppMessagesService(ctx.db);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.db.execute(sql`delete from whatsapp_messages`);
  await ctx.db.execute(sql`delete from whatsapp_session`);
  // The credentials are what name the line: the socket reads the number WhatsApp registered, never config.
  await sessions.writeCreds({ me: { id: `${LINE}:12@s.whatsapp.net` }, registered: true });
});

describe('an inbound message', () => {
  it('is written under the line it arrived on, with the conversation, the sender and the words', async () => {
    const { socket, library } = await started();
    library.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'IN-1', remoteJid: CONTACT, fromMe: false },
          pushName: 'Mona',
          messageTimestamp: 1_766_000_000,
          message: { conversation: 'السلام عليكم' },
        },
      ],
    });
    await tick();

    const rows = await ctx.db.select().from((await import('../src/db/schema/index.js')).whatsappMessages);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      lineNumber: LINE,
      conversationJid: CONTACT,
      providerMessageId: 'IN-1',
      direction: 'INBOUND',
      senderJid: CONTACT,
      senderName: 'Mona',
      body: 'السلام عليكم',
      mediaKind: null,
    });
    expect(rows[0]!.sentAt.toISOString()).toBe(new Date(1_766_000_000_000).toISOString());
    await socket.stop();
  });

  it('is stored once when WhatsApp redelivers it after a reconnect, and the duplicate is not an error', async () => {
    const events: { event: string; detail?: Record<string, unknown> }[] = [];
    const { socket, library } = await started(events);
    const message = {
      key: { id: 'IN-2', remoteJid: CONTACT, fromMe: false },
      messageTimestamp: 1_766_000_100,
      message: { conversation: 'مرة واحدة' },
    };
    library.emit('messages.upsert', { type: 'notify', messages: [message] });
    await tick();
    library.emit('messages.upsert', { type: 'append', messages: [message] });
    await tick();

    const { whatsappMessages } = await import('../src/db/schema/index.js');
    const rows = await ctx.db.select().from(whatsappMessages);
    expect(rows).toHaveLength(1);
    // The duplicate has to be a no-op, not an insert the unique index refused: a refused insert surfaces as a
    // store failure, and a link that logged one of those after every reconnect would be reporting a fault
    // that is really the normal case.
    const summaries = events.filter((e) => e.event === 'whatsapp.messages_stored').map((e) => e.detail);
    expect(summaries).toEqual([
      expect.objectContaining({ received: 1, stored: 1, duplicates: 0 }),
      expect.objectContaining({ received: 1, stored: 0, duplicates: 1 }),
    ]);
    expect(events.map((e) => e.event)).not.toContain('whatsapp.message_store_failed');
    await socket.stop();
  });

  it('names the person, not the group, as the sender of a group message', async () => {
    const { socket, library } = await started();
    library.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'IN-3', remoteJid: GROUP, fromMe: false, participant: CONTACT },
          pushName: 'Mona',
          messageTimestamp: 1_766_000_200,
          message: { extendedTextMessage: { text: 'in the group' } },
        },
      ],
    });
    await tick();

    const { whatsappMessages } = await import('../src/db/schema/index.js');
    const [row] = await ctx.db.select().from(whatsappMessages);
    expect(row).toMatchObject({ conversationJid: GROUP, senderJid: CONTACT, body: 'in the group' });
    await socket.stop();
  });

  it('keeps what a photo is without keeping the photo', async () => {
    const { socket, library } = await started();
    library.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'IN-4', remoteJid: CONTACT, fromMe: false },
          messageTimestamp: 1_766_000_300,
          message: { imageMessage: { mimetype: 'image/jpeg', caption: 'الشحنة وصلت' } },
        },
      ],
    });
    await tick();

    const { whatsappMessages } = await import('../src/db/schema/index.js');
    const [row] = await ctx.db.select().from(whatsappMessages);
    expect(row).toMatchObject({
      body: 'الشحنة وصلت',
      mediaKind: 'IMAGE',
      mediaMime: 'image/jpeg',
      mediaCaption: 'الشحنة وصلت',
    });
    await socket.stop();
  });

  it('stores nothing when the line is unknown, and says so in the log', async () => {
    // No credentials: the socket is the owner of the link but cannot name the number it would attribute to.
    await ctx.db.execute(sql`delete from whatsapp_session`);
    const events: { event: string; detail?: Record<string, unknown> }[] = [];
    const { socket, library } = await started(events);
    library.emit('messages.upsert', {
      type: 'notify',
      messages: [{ key: { id: 'IN-5', remoteJid: CONTACT, fromMe: false }, message: { conversation: 'x' } }],
    });
    await tick();

    const { whatsappMessages } = await import('../src/db/schema/index.js');
    expect(await ctx.db.select().from(whatsappMessages)).toHaveLength(0);
    expect(events.map((e) => e.event)).toContain('whatsapp.messages_without_line');
    await socket.stop();
  });

  it('drops a status broadcast, which is not a conversation anybody can answer', async () => {
    const { socket, library } = await started();
    library.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { id: 'IN-6', remoteJid: 'status@broadcast', fromMe: false },
          message: { conversation: 'a status' },
        },
      ],
    });
    await tick();

    const { whatsappMessages } = await import('../src/db/schema/index.js');
    expect(await ctx.db.select().from(whatsappMessages)).toHaveLength(0);
    await socket.stop();
  });
});

describe('an outbound message', () => {
  it('is written from what the library returned, so the console shows what went over the wire', async () => {
    const { socket, library } = await started();
    const answer = await socket.send(CONTACT, 'تم الشحن');

    expect(answer).toEqual({ providerMessageId: 'out-1' });
    expect(library.sent).toEqual([{ jid: CONTACT, text: 'تم الشحن' }]);

    const { whatsappMessages } = await import('../src/db/schema/index.js');
    const [row] = await ctx.db.select().from(whatsappMessages);
    expect(row).toMatchObject({
      lineNumber: LINE,
      conversationJid: CONTACT,
      providerMessageId: 'out-1',
      direction: 'OUTBOUND',
      body: 'تم الشحن',
    });
    await socket.stop();
  });

  it('writes no row when there is no socket to send through', async () => {
    const { socket } = await started();
    await socket.stop();
    expect(await socket.send(CONTACT, 'لن تصل')).toBeNull();

    const { whatsappMessages } = await import('../src/db/schema/index.js');
    expect(await ctx.db.select().from(whatsappMessages)).toHaveLength(0);
  });
});

describe('what is not a message', () => {
  it('refuses a payload with no id, no conversation, or nothing but bookkeeping', () => {
    expect(toMessageRow(LINE, { key: { remoteJid: CONTACT }, message: { conversation: 'no id' } })).toBeNull();
    expect(toMessageRow(LINE, { key: { id: 'x' }, message: { conversation: 'no conversation' } })).toBeNull();
    expect(toMessageRow(LINE, { key: { id: 'x', remoteJid: CONTACT }, message: { protocolMessage: {} } })).toBeNull();
    expect(
      toMessageRow(LINE, { key: { id: 'x', remoteJid: CONTACT }, message: { messageContextInfo: {} } }),
    ).toBeNull();
  });
});
