import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { WhatsAppMessagesService } from '../src/modules/whatsapp/whatsapp-messages.service.js';
import { WhatsAppOutboxService, WHATSAPP_OUTBOX_UNCONFIRMED } from '../src/modules/whatsapp/whatsapp-outbox.service.js';
import { WhatsAppAllowlist } from '../src/modules/whatsapp/whatsapp-allowlist.js';
import { REDACTED_OTP_BODY } from '../src/modules/whatsapp/whatsapp-redaction.js';
import { WhatsAppSocket, type WhatsAppSocketLike } from '../src/modules/whatsapp/whatsapp-socket.js';

/**
 * The console's send: a row the api writes, and the worker that answers it.
 *
 * Two things are being tested and they are different failures. The route must not accept the same message
 * twice - a double click is a second sentence to a real person - and the worker must not claim a row it will
 * not send, because a row stuck in SENDING is a message the platform can neither confirm nor deny.
 */
let ctx: TestCtx;
let adminToken: string;
let sessions: WhatsAppSessionService;
let messages: WhatsAppMessagesService;
let outbox: WhatsAppOutboxService;

const LINE = '201000000000';
const JID = '201111111111@s.whatsapp.net';

/** The console sends in this file go to these numbers, so the gate has to know them before the app is built. */
process.env.WHATSAPP_ALLOWLIST = '201111111111,201999999999';

beforeAll(async () => {
  ctx = await createTestApp();
  const seeded = await seededContext(ctx);
  adminToken = seeded.adminToken;
  sessions = new WhatsAppSessionService(ctx.db);
  messages = new WhatsAppMessagesService(ctx.db);
  outbox = new WhatsAppOutboxService(ctx.db, WhatsAppAllowlist.fromConfig(`${JID.replace(/\D/g, '')},201999999999`));
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

/** The console holds both halves of the conversation permission in these tests unless one removes it. */
beforeEach(async () => {
  await ctx.db.execute(
    sql`update users set permissions = array['conversations.read', 'conversations.write'] where role = 'PLATFORM_ADMIN'`,
  );
  await ctx.db.execute(sql`delete from whatsapp_outbox`);
  await ctx.db.execute(sql`delete from whatsapp_messages`);
  await ctx.db.execute(sql`delete from whatsapp_session`);
  await sessions.markLinked({ me: { id: `${LINE}:12@s.whatsapp.net` } }, LINE);
  // One inbound message, so the conversation exists on this line: the route answers conversations, and a jid
  // with nothing on it is refused rather than messaged.
  await messages.recordInbound(LINE, {
    key: { id: 'in-1', remoteJid: JID, fromMe: false },
    pushName: 'Hana',
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: 'hello' },
  });
});

const send = (jid = JID, body = 'a reply', idempotencyKey = 'key-00000001') =>
  request(ctx.http())
    .post(`/v1/admin/whatsapp/conversations/${encodeURIComponent(jid)}/messages`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ body, idempotencyKey });

const withSocket = async <T>(on: boolean, run: () => Promise<T>): Promise<T> => {
  const before = process.env.WHATSAPP_SOCKET_ENABLED;
  process.env.WHATSAPP_SOCKET_ENABLED = on ? 'true' : 'false';
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env.WHATSAPP_SOCKET_ENABLED;
    else process.env.WHATSAPP_SOCKET_ENABLED = before;
  }
};

describe('the send route', () => {
  it('refuses a caller who may read but not write, and names the permission it wanted', async () => {
    await ctx.db.execute(sql`update users set permissions = array['conversations.read'] where role = 'PLATFORM_ADMIN'`);
    await withSocket(true, async () => {
      const res = await send();
      expect(res.status).toBe(403);
      expect(res.body.permission).toBe('conversations.write');
    });
    const { rows } = (await ctx.db.execute(sql`select count(*)::int as n from whatsapp_outbox`)) as unknown as {
      rows: { n: number }[];
    };
    expect(rows[0]!.n).toBe(0);
  });

  it('refuses to queue a message when this deployment has no socket to send it', async () => {
    await withSocket(false, async () => {
      const res = await send();
      // A row written here would be a message nobody ever sends, and a console that accepted it would tell a
      // person their words are on the way.
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('whatsapp.socket_disabled');
    });
  });

  it('refuses a conversation that does not exist on the paired line', async () => {
    await withSocket(true, async () => {
      const res = await send('201999999999@s.whatsapp.net');
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('whatsapp.conversation_unknown');
    });
  });

  it('answers 202 with the row, and one idempotency key is one message however often it arrives', async () => {
    await withSocket(true, async () => {
      const first = await send(JID, 'same words', 'key-aaaaaaaa');
      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({ conversationJid: JID, body: 'same words', status: 'PENDING', error: null });
      expect(first.body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      const second = await send(JID, 'same words', 'key-aaaaaaaa');
      expect(second.status).toBe(202);
      // The same row, not a second one: a retry after a lost answer is the ordinary case, and it must not be a
      // second message to a person.
      expect(second.body.id).toBe(first.body.id);

      const { rows } = (await ctx.db.execute(sql`select count(*)::int as n from whatsapp_outbox`)) as unknown as {
        rows: { n: number }[];
      };
      expect(rows[0]!.n).toBe(1);
    });
  });

  it('records one audit row for a send, naming who sent it and never the words themselves', async () => {
    await withSocket(true, async () => {
      const first = await send(JID, 'audited words', 'key-audit-01');
      // The retry that answers with the same row must not add a second trail entry: nothing was sent twice.
      await send(JID, 'audited words', 'key-audit-01');

      const { rows } = (await ctx.db.execute(sql`
        select action, subject_kind as "subjectKind", subject_id as "subjectId", actor_user_id as "actorUserId",
               metadata::text as metadata
          from audit_events where action = 'WHATSAPP_MESSAGE_SENT' and subject_id = ${first.body.id}
      `)) as unknown as {
        rows: { action: string; subjectKind: string; subjectId: string; actorUserId: string | null; metadata: string }[];
      };
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ subjectKind: 'WHATSAPP_OUTBOX', subjectId: first.body.id });
      expect(rows[0]!.actorUserId).toBeTruthy();
      // The conversation is named; the message is not copied into the trail.
      expect(rows[0]!.metadata).toContain(JID);
      expect(rows[0]!.metadata).not.toContain('audited words');
    });
  });

  it('treats two different keys as two messages, because a person may send the same words twice', async () => {
    await withSocket(true, async () => {
      const first = await send(JID, 'same words', 'key-bbbbbbbb');
      const second = await send(JID, 'same words', 'key-cccccccc');
      expect(second.body.id).not.toBe(first.body.id);
    });
  });

  it('refuses an empty body and a body past the ceiling, without writing a row', async () => {
    await withSocket(true, async () => {
      expect((await send(JID, '   ', 'key-dddddddd')).status).toBe(400);
      expect((await send(JID, 'x'.repeat(4001), 'key-eeeeeeee')).status).toBe(400);
    });
  });

  it('refuses a request with no idempotency key', async () => {
    await withSocket(true, async () => {
      const res = await request(ctx.http())
        .post(`/v1/admin/whatsapp/conversations/${encodeURIComponent(JID)}/messages`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ body: 'no key' });
      expect(res.status).toBe(400);
    });
  });
});

/** A lock that behaves like one, and nothing else. */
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

/** A library socket that answers a send with an id, or with nothing when the test says it fails. */
function fakeSocket(answers: boolean) {
  const sent: { jid: string; text: string }[] = [];
  const handlers = new Map<string, (arg: never) => void>();
  const socket: WhatsAppSocketLike = {
    ev: {
      on: (event, handler) => {
        handlers.set(event, handler);
        return undefined;
      },
    },
    logout: async () => undefined,
    end: () => undefined,
    sendMessage: async (jid, content) => {
      sent.push({ jid, text: content.text });
      return answers ? { key: { id: `out-${sent.length}` } } : undefined;
    },
  };
  return { socket, sent, emit: (event: string, arg: unknown) => handlers.get(event)?.(arg as never) };
}

/**
 * Every socket a test starts, so one can never outlive its test.
 *
 * A socket left running keeps a poll timer alive against the same PGlite database the rest of the shard is
 * using, and a test that throws before its own stop() would leave that behind. Stopping them all here makes
 * the suite's silence the default rather than something each test has to remember.
 */
const openSockets: WhatsAppSocket[] = [];

afterEach(async () => {
  while (openSockets.length > 0) {
    const socket = openSockets.pop()!;
    await socket.stop().catch(() => undefined);
  }
});

const started = async (answers: boolean) => {
  const library = fakeSocket(answers);
  const socket = new WhatsAppSocket({
    pool: fakePool(),
    sessions,
    messages,
    outbox,
    connect: () => library.socket,
    qrToDataUrl: async (payload) => `data:${payload}`,
    heartbeatEveryMs: 60_000,
    pairPollMs: 60_000,
    // Short enough that the poll runs inside the test, long enough that it is a poll and not a loop.
    sendPollMs: 50,
    reconnectDelaysMs: [1],
    log: () => undefined,
  });
  await socket.start();
  openSockets.push(socket);
  return { socket, library };
};

const tick = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

const rowById = async (id: string) => outbox.byId(id);

describe('the worker that answers the row', () => {
  it('sends a queued message, writes it down as outbound, and marks the row sent', async () => {
    await withSocket(true, async () => {
      const queued = await send(JID, 'queued words', 'key-ffffffff');
      const { socket, library } = await started(true);
      await tick(150);

      expect(library.sent).toEqual([{ jid: JID, text: 'queued words' }]);
      const row = await rowById(queued.body.id);
      expect(row?.status).toBe('SENT');
      expect(row?.providerMessageId).toBe('out-1');
      expect(row?.sentAt).toBeInstanceOf(Date);

      // The thread the console reads is written by the same send, so a sent message is a message in the
      // conversation and not just a status on a row.
      const { rows } = (await ctx.db.execute(sql`
        select direction, source, body, provider_message_id as "providerMessageId"
          from whatsapp_messages where conversation_jid = ${JID} and direction = 'OUTBOUND'
      `)) as unknown as { rows: { direction: string; source: string; body: string; providerMessageId: string }[] };
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ body: 'queued words', providerMessageId: 'out-1', source: 'PLATFORM' });
      await socket.stop();
    });
  });

  it('files the platform own message once, even when the socket echoes it back', async () => {
    // The send returns a provider id, and WhatsApp hands the same message back through messages.upsert as
    // fromMe. Without the source column both arrived as OUTBOUND; with it, an echo written first would be
    // filed as the line's, which is the wrong author. One row, still PLATFORM, is the property the thread's
    // label depends on.
    await withSocket(true, async () => {
      await send(JID, 'queued words', 'key-hhhhhhhh');
      const { socket, library } = await started(true);
      await tick(150);
      library.emit('messages.upsert', {
        messages: [
          {
            key: { id: 'out-1', remoteJid: JID, fromMe: true },
            message: { conversation: 'queued words' },
            messageTimestamp: Math.floor(Date.now() / 1000),
          },
        ],
      });
      await tick(150);
      const { rows } = (await ctx.db.execute(sql`
        select source, count(*)::int as n
          from whatsapp_messages where provider_message_id = 'out-1' group by source
      `)) as unknown as { rows: { source: string; n: number }[] };
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({ source: 'PLATFORM', n: 1 });
      await socket.stop();
    });
  });

  it('stores a login code redacted, and keeps the fact that it went out', async () => {
    await withSocket(true, async () => {
      // The OTP transport is the only writer whose key starts with `otp:`, so that prefix is what marks a row
      // as carrying a one-time credential.
      const code = '4817';
      const queued = await send(JID, `كود الدخول الخاص بك هو ${code}. صالح لمدة 10 دقيقة.`, 'otp:201000000000:201111111111:2026-12-24T00:00:00Z');
      const { socket, library } = await started(true);
      await tick(150);

      // The message that left is the real one: the person received their code.
      expect(library.sent[0]!.text).toContain(code);

      const { rows } = (await ctx.db.execute(sql`
        select body from whatsapp_messages where conversation_jid = ${JID} and direction = 'OUTBOUND'
      `)) as unknown as { rows: { body: string }[] };
      expect(rows).toHaveLength(1);
      expect(rows[0]!.body).toBe(REDACTED_OTP_BODY);
      expect(rows[0]!.body).not.toContain(code);

      // And the queue row keeps its history - line, number, WhatsApp's id, when - without the code.
      const row = await rowById(queued.body.id);
      expect(row?.status).toBe('SENT');
      expect(row?.providerMessageId).toBe('out-1');
      expect(row?.body).toBe(REDACTED_OTP_BODY);
      expect(row?.body).not.toContain(code);
      await socket.stop();
    });
  });

  it('marks the row failed when the send is refused, and does not write it into the conversation', async () => {
    await withSocket(true, async () => {
      const queued = await send(JID, 'refused words', 'key-gggggggg');
      const { socket } = await started(false);
      await tick(150);
      const row = await rowById(queued.body.id);
      expect(row?.status).toBe('FAILED');
      expect(row?.error).toBe('SEND_FAILED');
      const { rows } = (await ctx.db.execute(sql`
        select count(*)::int as n from whatsapp_messages where direction = 'OUTBOUND'
      `)) as unknown as { rows: { n: number }[] };
      expect(rows[0]!.n).toBe(0);
      await socket.stop();
    });
  });

  it('marks a row claimed by a worker that never answered as unconfirmed rather than retrying it', async () => {
    const { row } = await outbox.enqueue({
      lineNumber: LINE,
      conversationJid: JID,
      body: 'lost words',
      idempotencyKey: 'key-hhhhhhhh',
    });
    await ctx.db.execute(sql`
      update whatsapp_outbox set status = 'SENDING', attempts = 1, requested_at = now() - interval '10 minutes'
       where id = ${row.id}
    `);
    const swept = await outbox.sweepStaleSending();
    expect(swept).toBe(1);
    const after = await rowById(row.id);
    expect(after?.status).toBe('FAILED');
    expect(after?.error).toBe(WHATSAPP_OUTBOX_UNCONFIRMED);
  });

  it('purges sent rows past the window and keeps everything a person still needs', async () => {
    const old = await outbox.enqueue({ lineNumber: LINE, conversationJid: JID, body: 'old', idempotencyKey: 'key-old-01' });
    const recent = await outbox.enqueue({ lineNumber: LINE, conversationJid: JID, body: 'recent', idempotencyKey: 'key-new-01' });
    const failed = await outbox.enqueue({ lineNumber: LINE, conversationJid: JID, body: 'failed', idempotencyKey: 'key-bad-01' });
    await ctx.db.execute(sql`
      update whatsapp_outbox set status = 'SENT', sent_at = now() - interval '40 days' where id = ${old.row.id}
    `);
    await ctx.db.execute(sql`update whatsapp_outbox set status = 'SENT', sent_at = now() where id = ${recent.row.id}`);
    await ctx.db.execute(sql`update whatsapp_outbox set status = 'FAILED', error = 'SEND_FAILED' where id = ${failed.row.id}`);

    expect(await outbox.purgeSent()).toBe(1);
    expect(await outbox.byId(old.row.id)).toBeUndefined();
    // A recent send is still answerable, and a failure is somebody's unfinished business rather than old news.
    expect(await outbox.byId(recent.row.id)).toBeDefined();
    expect(await outbox.byId(failed.row.id)).toBeDefined();
  });

  it('does not claim a row twice: the second claim of the same batch comes back empty', async () => {
    await outbox.enqueue({ lineNumber: LINE, conversationJid: JID, body: 'once', idempotencyKey: 'key-iiiiiiii' });
    const first = await outbox.claim(LINE);
    const second = await outbox.claim(LINE);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });
});
