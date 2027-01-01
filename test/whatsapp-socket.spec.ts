import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDb, type TestDb } from './db-fixtures.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { WhatsAppMessagesService } from '../src/modules/whatsapp/whatsapp-messages.service.js';
import { WhatsAppOutboxService } from '../src/modules/whatsapp/whatsapp-outbox.service.js';
import {
  WHATSAPP_SOCKET_LOCK_KEY,
  WhatsAppSocket,
  type ConnectionUpdate,
  type WhatsAppSocketLike,
} from '../src/modules/whatsapp/whatsapp-socket.js';

/**
 * The socket's lifecycle, without a phone.
 *
 * The library is behind a seam, so every event this file sends is a real event the socket has to decide
 * about: a code to store, a link to record, a drop to retry, an event from a socket that has already been
 * replaced. The database is real (PGlite), so what the console would read is read here.
 */
let ctx: TestDb;
let sessions: WhatsAppSessionService;
let messages: WhatsAppMessagesService;

/** A lock that behaves like one: the second holder is refused until the first releases. */
function fakePool() {
  let held = false;
  const queries: string[] = [];
  return {
    queries,
    connect: async () => ({
      query: async (text: string) => {
        queries.push(text);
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
  } as unknown as { connect: () => Promise<{ query: (t: string, p?: unknown[]) => Promise<{ rows: { ok: boolean }[] }>; release: () => void }>; queries: string[] };
}

/** A socket the test drives: it records what was asked of it and lets the test emit events. */
function fakeSocket() {
  const handlers = new Map<string, (arg: never) => void>();
  const state = { ended: 0, loggedOut: 0 };
  const socket: WhatsAppSocketLike = {
    ev: {
      on: (event, handler) => {
        handlers.set(event, handler);
        return undefined;
      },
    },
    logout: async () => {
      state.loggedOut += 1;
    },
    end: () => {
      state.ended += 1;
    },
  };
  return {
    socket,
    state,
    emit: (event: string, arg: unknown) => handlers.get(event)?.(arg as never),
  };
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

const socketFor = (input: {
  pool?: ReturnType<typeof fakePool>;
  sockets?: ReturnType<typeof fakeSocket>[];
  heartbeatEveryMs?: number;
  pairPollMs?: number;
  reconnectDelaysMs?: number[];
  qrCalls?: string[];
  qrTtlMs?: number;
}) => {
  const pool = input.pool ?? fakePool();
  const created = input.sockets ?? [];
  const socket = new WhatsAppSocket({
    pool: pool as never,
    sessions,
    messages,
    outbox: new WhatsAppOutboxService(ctx.db),
    connect: () => {
      const next = fakeSocket();
      created.push(next);
      return next.socket;
    },
    qrToDataUrl: async (payload) => {
      input.qrCalls?.push(payload);
      return `data:image/png;base64,${Buffer.from(payload).toString('base64')}`;
    },
    sendPollMs: 60_000,
    heartbeatEveryMs: input.heartbeatEveryMs ?? 10_000,
    pairPollMs: input.pairPollMs ?? 10_000,
    qrTtlMs: input.qrTtlMs,
    reconnectDelaysMs: input.reconnectDelaysMs ?? [1],
    log: () => undefined,
  });
  return { socket, pool, created };
};

beforeAll(async () => {
  ctx = await createTestDb();
  sessions = new WhatsAppSessionService(ctx.db);
  messages = new WhatsAppMessagesService(ctx.db);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.db.execute(sql`delete from whatsapp_session`);
});

describe('the WhatsApp socket', () => {
  it('takes the lock, connects once, and beats so the console can read LINKED', async () => {
    const { socket, pool, created } = socketFor({ heartbeatEveryMs: 5 });
    expect(await socket.start()).toBe(true);
    expect(socket.isOwner()).toBe(true);
    expect(pool.queries.some((q) => q.includes('pg_try_advisory_lock'))).toBe(true);
    expect(created.length).toBe(1);

    created[0]!.emit('connection.update', { connection: 'open' } as ConnectionUpdate);
    await tick();
    const row = await sessions.row();
    expect(row?.heartbeatAt).toBeTruthy();
    await socket.stop();
    expect(pool.queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(true);
  });

  it('refuses to be a second owner of the same link', async () => {
    const pool = fakePool();
    const first = socketFor({ pool });
    const second = socketFor({ pool });
    expect(await first.socket.start()).toBe(true);
    expect(await second.socket.start()).toBe(false);
    expect(second.created.length).toBe(0);
    await first.socket.stop();
  });

  it('stores the code the library produced, sealed, with an expiry', async () => {
    const { socket, created } = socketFor({});
    await socket.start();
    created[0]!.emit('connection.update', { qr: 'pair-me' } as ConnectionUpdate);
    await tick();
    const view = await sessions.state();
    expect(view.state).toBe('WAITING_FOR_SCAN');
    expect(view.qr?.imageDataUrl).toContain('data:image/png;base64,');
    expect(view.qr!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    await socket.stop();
  });

  it('records the number WhatsApp paired, and forgets it when WhatsApp logs the link out', async () => {
    await sessions.writeCreds({ me: { id: '201000000000:12@s.whatsapp.net' }, registered: true });
    const { socket, created } = socketFor({});
    await socket.start();
    created[0]!.emit('connection.update', { connection: 'open' } as ConnectionUpdate);
    await tick();
    let view = await sessions.state();
    expect(view.state).toBe('LINKED');
    expect(view.linked?.phoneNumber).toBe('201000000000');

    // 401 is WhatsApp ending the link, not a dropped connection: the credentials are dead and the
    // console must say the number needs pairing again.
    created[0]!.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    } as ConnectionUpdate);
    await tick();
    view = await sessions.state();
    expect(view.state).toBe('NOT_LINKED');
    await socket.stop();
  });

  it('reconnects after a drop that was not a logout', async () => {
    const { socket, created } = socketFor({ reconnectDelaysMs: [1] });
    await socket.start();
    created[0]!.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 428 } } },
    } as ConnectionUpdate);
    await tick(60);
    expect(created.length).toBe(2);
    await socket.stop();
  });

  it('opens the next code cycle at once when a QR cycle ends, instead of paying the reconnect backoff', async () => {
    // A cycle that ends because nobody scanned is the normal state of an unpaired number. If it were paid
    // for out of the backoff meant for a dropped link, the console would sit on an expired code for a
    // minute: the delays here are 1ms then 60s, so the third socket only opens if the 408 resets the count.
    const { socket, created } = socketFor({ reconnectDelaysMs: [1, 60_000] });
    await socket.start();
    created[0]!.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 428 } } },
    } as ConnectionUpdate);
    await tick(60);
    expect(created.length).toBe(2);

    created[1]!.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    } as ConnectionUpdate);
    await tick(60);
    expect(created.length).toBe(3);
    await socket.stop();
  });

  it('draws a code as live for the twenty seconds the library keeps it, not for a minute', async () => {
    // The library emits a fresh code every twenty seconds and the previous one stops working when it does.
    // A row that claimed a minute would tell the console a dead code is still worth scanning.
    const { socket, created } = socketFor({});
    await socket.start();
    created[0]!.emit('connection.update', { qr: 'live-code' } as ConnectionUpdate);
    await tick(60);
    const left = (await sessions.state()).qr!.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(15_000);
    expect(left).toBeLessThanOrEqual(20_000);
    await socket.stop();
  });

  it('ignores an event from a socket that has already been replaced', async () => {
    const qrCalls: string[] = [];
    const { socket, created } = socketFor({ reconnectDelaysMs: [1], qrCalls });
    await socket.start();
    created[0]!.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 428 } } },
    } as ConnectionUpdate);
    await tick(60);
    expect(created.length).toBe(2);

    // A positive control first: the socket that owns the link can still draw a code, so a passing
    // assertion below cannot be the code path simply never running.
    created[1]!.emit('connection.update', { qr: 'live-code' } as ConnectionUpdate);
    await tick(60);
    expect(qrCalls).toEqual(['live-code']);

    // The replaced socket answers late with a code. It belongs to a generation that no longer exists, so
    // the console must not start drawing it.
    created[0]!.emit('connection.update', { qr: 'stale-code' } as ConnectionUpdate);
    await tick(60);
    expect(qrCalls).toEqual(['live-code']);
    expect((await sessions.state()).qr?.imageDataUrl).not.toContain('c3RhbGUtY29kZQ');
    await socket.stop();
  });

  it('answers an unlink request from the row by logging out and forgetting the link', async () => {
    await sessions.writeCreds({ me: { id: '201000000000:12@s.whatsapp.net' }, registered: true });
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    const { socket, created } = socketFor({ pairPollMs: 5 });
    await socket.start();
    await sessions.requestUnlink();
    await tick(80);
    expect(created[0]!.state.loggedOut).toBe(1);
    const view = await sessions.state();
    expect(view.state).toBe('NOT_LINKED');
    await socket.stop();
  });

  it('starts a fresh connection for a pairing request, and only once for one request', async () => {
    const { socket, created } = socketFor({ pairPollMs: 5 });
    await socket.start();
    await sessions.requestPair();
    await tick(80);
    const afterFirst = created.length;
    expect(afterFirst).toBeGreaterThanOrEqual(2);
    // The same request, still on the row, must not keep restarting the connection.
    await tick(80);
    expect(created.length).toBe(afterFirst);
    await socket.stop();
  });

  it('overwrites the code on every emit, and moves its expiry with it', async () => {
    const { socket, created } = socketFor({ qrTtlMs: 60_000 });
    await socket.start();
    created[0]!.emit('connection.update', { qr: 'first-code' } as ConnectionUpdate);
    await tick(60);
    const first = await sessions.state();
    expect(first.qr?.imageDataUrl).toContain(Buffer.from('first-code').toString('base64'));
    const firstExpiry = first.qr!.expiresAt.getTime();

    // Baileys emits a new code every twenty seconds and the previous one stops working, so the row has to
    // carry the code that is valid now rather than the first one it ever saw.
    created[0]!.emit('connection.update', { qr: 'second-code' } as ConnectionUpdate);
    await tick(60);
    const second = await sessions.state();
    expect(second.qr?.imageDataUrl).toContain(Buffer.from('second-code').toString('base64'));
    expect(second.qr?.imageDataUrl).not.toContain(Buffer.from('first-code').toString('base64'));
    expect(second.qr!.expiresAt.getTime()).toBeGreaterThanOrEqual(firstExpiry);
    await socket.stop();
  });

  it('logs a handover when the heartbeat it finds is still warm, and a release when it gives the lock up', async () => {
    const events: { event: string; detail?: Record<string, unknown> }[] = [];
    const pool = fakePool();
    const first = socketFor({ pool, heartbeatEveryMs: 60_000 });
    const logging = (input: { pool: ReturnType<typeof fakePool> }) => {
      const created: ReturnType<typeof fakeSocket>[] = [];
      const socket = new WhatsAppSocket({
        pool: input.pool as never,
        sessions,
        messages,
        outbox: new WhatsAppOutboxService(ctx.db),
        connect: () => {
          const next = fakeSocket();
          created.push(next);
          return next.socket;
        },
        qrToDataUrl: async (payload) => `data:${payload}`,
        heartbeatEveryMs: 60_000,
        pairPollMs: 60_000,
        sendPollMs: 60_000,
        log: (event, detail) => events.push({ event, detail }),
      });
      return { socket, created };
    };
    await sessions.writeCreds({ me: { id: '201000000000:12@s.whatsapp.net' }, registered: true });
    await first.socket.start();
    // A live owner has just beaten, then gave the lock up; the next process to take it inherits a
    // heartbeat that is still warm, which is exactly what a handover looks like.
    await sessions.heartbeat(new Date());
    await first.socket.stop();
    const second = logging({ pool });
    await second.socket.start();
    expect(events.some((e) => e.event === 'whatsapp.takeover')).toBe(true);
    await second.socket.stop();
    const release = events.find((e) => e.event === 'whatsapp.released');
    expect(release).toBeTruthy();
    expect(typeof release!.detail?.heldMs).toBe('number');
  });

  it('uses one lock key, so two processes cannot disagree about who owns the socket', () => {
    expect(WHATSAPP_SOCKET_LOCK_KEY).toBe(812_301_001);
  });
});


describe('the library’s own log lines', () => {
  it('goes through our logger with the paired number reduced, rather than printing it in full', async () => {
    const { baileysLogger, whatsappConnectOptions } = await import('../src/modules/whatsapp/whatsapp-socket.js');
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      // The shape the library logs on linking: the number in `myPN`, in the device form.
      baileysLogger().info({ class: 'baileys', myPN: '201000001234:59@s.whatsapp.net', myLID: '14744740225046:59@lid' }, 'Own LID session created successfully');
    } finally {
      spy.mockRestore();
    }
    const line = JSON.parse(lines[0]!);
    expect(line['service.name']).toMatch(/-worker$/);
    expect(line.message).toBe('Own LID session created successfully');
    expect(line.myPN).toBe('••••1234:59@s.whatsapp.net');
    // A LID is not a number, so it stays: it is the identifier that tells two sessions apart.
    expect(line.myLID).toBe('14744740225046:59@lid');
    // And the socket opens with that logger rather than the library's own.
    expect(whatsappConnectOptions({} as any).logger).toBeTruthy();
  });

  it('records a delivery acknowledgement and an edit that arrive in the same messages.update event', async () => {
    await sessions.writeCreds({ me: { id: '201000000000:12@s.whatsapp.net' }, registered: true });
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    await ctx.db.execute(sql`
      insert into whatsapp_messages (line_number, conversation_jid, provider_message_id, direction, source, delivery_status, body, sent_at)
      values ('201000000000', '201000000001@s.whatsapp.net', 'wamid.BOTH', 'OUTBOUND', 'PLATFORM', 'SENT', 'first words', now())
    `);
    const { socket, created } = socketFor({});
    expect(await socket.start()).toBe(true);

    // One event, two entries, which is the shape the library declares: `messages.update` is WAMessageUpdate[],
    // so a receipt and an edit for the same message arrive in the same array. A handler that decides once for
    // the whole event - or that expects an `updates` envelope - records one of these and loses the other.
    created[0]!.emit('messages.update', [
      { key: { id: 'wamid.BOTH' }, update: { status: 3 } },
      {
        key: { id: 'wamid.BOTH' },
        update: {
          message: {
            protocolMessage: {
              key: { id: 'wamid.BOTH' },
              editedMessage: { conversation: 'second words' },
              timestampMs: Date.now(),
            },
          },
        },
      },
    ]);
    await tick(150);

    const { rows: messageRows } = (await ctx.db.execute(sql`
      select delivery_status, body from whatsapp_messages where provider_message_id = 'wamid.BOTH'
    `)) as unknown as { rows: { delivery_status: string; body: string }[] };
    // The acknowledgement moved the row: 3 is DELIVERED, and it was SENT before.
    expect(messageRows[0]?.delivery_status).toBe('DELIVERED');
    // The edit moved it too, and the words it replaced are kept rather than overwritten.
    expect(messageRows[0]?.body).toBe('second words');

    const { rows: editRows } = (await ctx.db.execute(sql`
      select previous_body, new_body from whatsapp_message_edits where provider_message_id = 'wamid.BOTH'
    `)) as unknown as { rows: { previous_body: string; new_body: string }[] };
    expect(editRows).toHaveLength(1);
    expect(editRows[0]?.previous_body).toBe('first words');
    expect(editRows[0]?.new_body).toBe('second words');
    await socket.stop();
  });

  it('records a revocation and an acknowledgement that arrive in the same messages.update event', async () => {
    await sessions.writeCreds({ me: { id: '201000000000:12@s.whatsapp.net' }, registered: true });
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    await ctx.db.execute(sql`
      insert into whatsapp_messages (line_number, conversation_jid, provider_message_id, direction, source, delivery_status, body, sent_at)
      values ('201000000000', '201000000001@s.whatsapp.net', 'wamid.REVOKE', 'INBOUND', 'LINE', 'SENT', 'words that will be withdrawn', now())
    `);
    const { socket, created } = socketFor({});
    expect(await socket.start()).toBe(true);

    // A revoke is protocol type 0 and carries no editedMessage. It travels in the same array as a receipt, so the
    // handler has to read both entries rather than deciding once for the event.
    created[0]!.emit('messages.update', [
      { key: { id: 'wamid.REVOKE' }, update: { status: 3 } },
      {
        key: { id: 'wamid.REVOKE' },
        update: {
          message: {
            protocolMessage: {
              key: { id: 'wamid.REVOKE' },
              type: 0,
              timestampMs: 1_798_000_000_000,
            },
          },
        },
      },
    ]);
    await tick(150);

    const { rows: messageRows } = (await ctx.db.execute(sql`
      select delivery_status, body, revoked_at from whatsapp_messages where provider_message_id = 'wamid.REVOKE'
    `)) as unknown as { rows: { delivery_status: string; body: string; revoked_at: string | null }[] };
    expect(messageRows[0]?.delivery_status).toBe('DELIVERED');
    // The words are kept - the row says what was withdrawn - and the marker is what tells the screen not to draw it.
    expect(messageRows[0]?.body).toBe('words that will be withdrawn');
    expect(messageRows[0]?.revoked_at).toBeTruthy();

    const { rows: revokeRows } = (await ctx.db.execute(sql`
      select revoked_by from whatsapp_message_revokes where provider_message_id = 'wamid.REVOKE'
    `)) as unknown as { rows: { revoked_by: string }[] };
    expect(revokeRows).toHaveLength(1);
    expect(revokeRows[0]?.revoked_by).toBe('SENDER');
    await socket.stop();
  });
});
