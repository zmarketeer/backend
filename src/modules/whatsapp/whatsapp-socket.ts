import type { Pool, PoolClient } from 'pg';
import type { AuthenticationState } from '@whiskeysockets/baileys';
import type { WhatsAppSessionService } from './whatsapp-session.service.js';
import {
  deliveryStatusFromProvider,
  editIn,
  revokeIn,
  type WhatsAppIncomingMessage,
  type WhatsAppMessagesService,
} from './whatsapp-messages.service.js';
import type { WhatsAppOutboxService } from './whatsapp-outbox.service.js';
import { DbAuthState } from './whatsapp-auth-state.js';
import { OTP_KEY_PREFIX, REDACTED_OTP_BODY, redactLogDetail } from './whatsapp-redaction.js';
import { serviceName, writeLine } from '../../common/json-logger.js';

/**
 * The one process that holds the WhatsApp link.
 *
 * The session row, the sealed credentials and the state machine were already in place; this is the
 * socket that makes them true. Three rules decide the shape of it:
 *
 *   - One owner. A second socket on the same credentials is two devices fighting over one account, and
 *     WhatsApp resolves that by logging one of them out. Ownership is therefore a Postgres advisory lock
 *     held on a connection that lives exactly as long as the socket: a worker that loses the lock has
 *     nothing to clean up, and a worker that dies releases it when its connection drops.
 *   - The row is the truth, the socket is the reporter. Every fact the console draws - the code, the
 *     number, the beat - is written to the row, because the api cannot see this process.
 *   - An event from a socket that has been replaced is not an event. Reconnects create a new socket while
 *     the old one may still deliver a close or an open; each socket carries a generation, and anything
 *     arriving from an older one is dropped rather than written over the newer truth.
 */

/**
 * Whether this deployment is allowed to hold the link at all.
 *
 * One definition, read by both processes: the worker decides whether to start the socket with it, and the
 * api tells the console what it says. Two readings of the same variable would eventually disagree, and the
 * console would offer a pairing button against a deployment that will never answer it.
 */
export function whatsappSocketEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WHATSAPP_SOCKET_ENABLED === 'true';
}

/** The options the socket is opened with, and the two that are set rather than inherited. */
export type WhatsAppConnectOptions = {
  auth: AuthenticationState;
  printQRInTerminal: false;
  markOnlineOnConnect: false;
  /** The library's own log lines go through `baileysLogger`, so the paired number in them is reduced like ours. */
  logger: ReturnType<typeof baileysLogger>;
};

/**
 * How the socket is opened, in one place, so the presence decision is visible and testable.
 *
 * `markOnlineOnConnect: false` keeps this line from reading as a phone that is never put down. The socket is
 * a server process: it is connected at 3am, on a Friday, and the library's default publishes that as the
 * account being online, to everyone in the contacts of the number that is paired. Being connected is a fact
 * about a process, not a statement by a person, and the only thing on this line that speaks for a person is
 * a message somebody chose to send.
 *
 * It changes nothing about receiving or sending. Presence is a status the library publishes on the socket,
 * not the connection itself: messages still arrive, and `send()` below reads `this.socket` and the paired
 * credentials, never the presence flag.
 */
/**
 * The library's own log lines, through ours.
 *
 * Baileys logs for itself, and on linking it prints the paired number in full - `myPN` - into the same stdout the
 * drain ships. That is the number this platform's customers reach, and a log store keeps it far longer than the
 * session. Its lines are worth keeping (a socket that drops says why in them), so they go through the same
 * `writeLine` and the same reduction as ours instead of being silenced: the number keeps its last four digits and
 * everything else about the line survives.
 */
export function baileysLogger(): any {
  const at = (level: string) => (first: unknown, second?: string) => {
    const detail = first && typeof first === 'object' ? redactLogDetail(first as Record<string, unknown>) : {};
    const message = second ?? (typeof first === 'string' ? first : 'whatsapp');
    writeLine(serviceName('zmarketeer-worker'), level, message, { class: 'baileys', ...detail });
  };
  const logger: any = {
    level: 'info',
    trace: at('DEBUG'),
    debug: at('DEBUG'),
    info: at('INFO'),
    warn: at('WARN'),
    error: at('ERROR'),
    fatal: at('ERROR'),
  };
  // The library asks for child loggers; one object is enough because every line ends up in the same place.
  logger.child = () => logger;
  return logger;
}

export function whatsappConnectOptions(auth: AuthenticationState): WhatsAppConnectOptions {
  return { auth, printQRInTerminal: false, markOnlineOnConnect: false, logger: baileysLogger() };
}

/** The advisory lock a socket owner holds. Any stable number works; it only has to be ours alone. */
export const WHATSAPP_SOCKET_LOCK_KEY = 812_301_001;

/** How often the socket says it is alive. The console treats a beat older than a minute as gone. */
export const WHATSAPP_HEARTBEAT_INTERVAL_MS = 15_000;

/** How often the row is read for a pairing request the console left there. */
export const WHATSAPP_PAIR_POLL_MS = 3_000;

/**
 * How often the socket looks for a message the console asked it to send.
 *
 * Two seconds, shorter than the pairing poll: a person waiting on a reply they just wrote is watching the
 * thread, and three seconds of nothing reads as a send that did not work. The claim is atomic, so a poll this
 * frequent costs a statement and cannot double-send.
 */
export const WHATSAPP_SEND_POLL_MS = 2_000;

/**
 * How long a code the socket produced is drawn before the console should ask for another.
 *
 * Twenty seconds, not a minute: the library emits a fresh code every twenty seconds and the previous one
 * stops working when it does, so a row that claimed sixty would tell the console a code is live for forty
 * seconds after WhatsApp stopped accepting it.
 */
export const WHATSAPP_QR_TTL_MS = 20_000;

/**
 * The status a QR cycle ends with when nobody scanned in time: the library gave up on its refs.
 *
 * It is not a failed connection - the link was never made - so it must not be paid for out of the
 * reconnect backoff, or the console sits on a dead code for a minute waiting for a delay meant for a
 * dropped link.
 */
export const WHATSAPP_QR_CYCLE_ENDED_STATUS = 408;

/** Reconnect backoff after a drop that was not a logout: fast at first, then patient. */
export const WHATSAPP_RECONNECT_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/** Enough of Baileys' socket to run it and to stand in for it in a test. */
export type WhatsAppSocketLike = {
  ev: { on: (event: string, handler: (arg: never) => void) => unknown };
  logout: (message?: string) => Promise<void>;
  end: (error?: Error) => void;
  ws?: { close: () => void };
  /** Present on a real socket; a test that never sends does not have to provide one. */
  sendMessage?: (jid: string, content: { text: string }) => Promise<{ key?: { id?: string | null } } | undefined>;
};

/** What a `messages.upsert` event carries, narrowed to the part this file reads. */
export type MessagesUpsert = { messages?: WhatsAppIncomingMessage[]; type?: string };

/**
 * One entry of a `messages.update` event, which is the event's whole shape: an array of these.
 *
 * The library says so itself - `@whiskeysockets/baileys` 7.2.2 declares `'messages.update': WAMessageUpdate[]`
 * (`lib/Types/Events.d.ts:69`) with each entry `{ key, update }` and `update` a partial message
 * (`lib/Types/Message.d.ts:465`). So one event can carry both kinds of change at once: an acknowledgement in
 * `update.status` and an edit in `update.message.protocolMessage.editedMessage`. The handler dispatches per
 * entry for that reason; a handler that expected a single object with an `updates` array would read undefined
 * on every event and record nothing.
 */
export type MessagesUpdate = {
  key?: { id?: string | null; remoteJid?: string | null } | null;
  update?: { status?: number | null; message?: Record<string, unknown> | null } | null;
};

/** What a connection update carries, narrowed to the fields this file acts on. */
export type ConnectionUpdate = {
  connection?: 'connecting' | 'open' | 'close';
  qr?: string;
  lastDisconnect?: { error?: { output?: { statusCode?: number } } };
};

export type WhatsAppSocketDeps = {
  /** A pool, not a client: the lock needs a connection of its own, held for the socket's lifetime. */
  pool: Pick<Pool, 'connect'>;
  sessions: WhatsAppSessionService;
  /**
   * Where a message goes once the socket has it. Required, not optional: a socket with no store is a
   * deployment that looks linked and keeps nothing, which is the state this work exists to end. A caller
   * that has nothing to write passes a store that says so out loud.
   */
  messages: Pick<WhatsAppMessagesService, 'recordInbound' | 'recordOutbound' | 'markDeliveryStatus' | 'recordEdit' | 'recordRevoke'>;
  /**
   * Where a send the console asked for waits.
   *
   * Required for the same reason `messages` is: a deployment that can read a conversation and cannot answer it
   * is a screen that shows a person their own messages and offers a box that does nothing.
   */
  outbox: Pick<WhatsAppOutboxService, 'claim' | 'markSent' | 'markFailed' | 'sweepStaleSending' | 'purgeSent'>;
  /** The library, behind a seam so the whole lifecycle can be tested without a phone. */
  connect: (auth: AuthenticationState) => WhatsAppSocketLike;
  /** Turns the library's QR payload into something a console can draw. */
  qrToDataUrl: (payload: string) => Promise<string>;
  heartbeatEveryMs?: number;
  pairPollMs?: number;
  sendPollMs?: number;
  qrTtlMs?: number;
  reconnectDelaysMs?: number[];
  log?: (event: string, detail?: Record<string, unknown>) => void;
};

/**
 * The socket's own log lines, as the worker's.
 *
 * The socket writes them itself rather than through Nest, so this is the one place that has to name the service
 * by hand - and it names it the same as every other line the worker writes, so a dropped socket groups with the
 * process that dropped it.
 *
 * Two identifiers are reduced on the way out, and both are the person on the other end: the number itself, and the
 * jid - which on WhatsApp is usually the number again (`201000000000@s.whatsapp.net`), so masking one and logging
 * the other would be cosmetic. What stays is the last four digits, enough to tell two lines apart and to match a
 * conversation to the complaint in front of an operator. A group jid or a LID is left whole: it is not a number.
 */
const defaultLog = (event: string, detail: Record<string, unknown> = {}) =>
  writeLine(serviceName('zmarketeer-worker'), 'INFO', event, redactLogDetail(detail));

/**
 * The socket, its lock, and its timers.
 *
 * Nothing here throws to the caller: a socket that cannot start is a state the console already draws
 * (NOT_LINKED or DISCONNECTED), and a socket that drops is a state it draws too. Failures are logged and
 * the row is left telling the truth.
 */
export class WhatsAppSocket {
  private lockClient: PoolClient | null = null;
  private socket: WhatsAppSocketLike | null = null;
  private auth: DbAuthState | null = null;
  private generation = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private pairPoll: NodeJS.Timeout | null = null;
  private sendPoll: NodeJS.Timeout | null = null;
  /** One outbox poll at a time: a slow send must not let the next tick claim a second batch. */
  private sending = false;
  /** When the outbox was last trimmed. A queue is trimmed once a day, not on every poll. */
  private lastPurgeAt: number | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stopping = false;
  private started = false;
  /** When this process took the lock, so giving it up can say how long it held the link. */
  private ownedSince: Date | null = null;
  /** The pairing request the socket has already acted on, so one request is one code. */
  private handledPairRequestAt: number | null = null;
  /** The unlink request the socket has already acted on, for the same reason. */
  private handledUnlinkRequestAt: number | null = null;
  private readonly log: (event: string, detail?: Record<string, unknown>) => void;

  constructor(private readonly deps: WhatsAppSocketDeps) {
    this.log = deps.log ?? defaultLog;
  }

  /**
   * Take ownership and connect.
   *
   * Answers false when another process holds the lock, which is not an error: it is the second worker of
   * a two-replica deployment doing the right thing. Answers true when this process is now the owner,
   * whether or not the link itself is established - a socket that cannot reach WhatsApp is still the one
   * owner, and its row says DISCONNECTED rather than nothing at all.
   */
  async start(): Promise<boolean> {
    if (this.started) return true;
    const client = await this.deps.pool.connect();
    let acquired = false;
    try {
      const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [
        WHATSAPP_SOCKET_LOCK_KEY,
      ]);
      acquired = rows[0]?.ok === true;
    } catch (error) {
      client.release();
      this.log('whatsapp.lock_failed', { message: (error as Error).message });
      return false;
    }
    if (!acquired) {
      client.release();
      this.log('whatsapp.not_owner', { reason: 'another process holds the socket lock' });
      return false;
    }
    this.lockClient = client;
    this.started = true;
    this.stopping = false;
    this.ownedSince = new Date();
    // A heartbeat that is still warm means another process was holding this link moments ago. That is a
    // handover, not a fresh start, and the two look identical in the row without this line.
    const previous = await this.deps.sessions.row().catch(() => undefined);
    const beat = previous?.heartbeatAt?.getTime() ?? null;
    const warm = beat !== null && Date.now() - beat < 2 * (this.deps.heartbeatEveryMs ?? WHATSAPP_HEARTBEAT_INTERVAL_MS);
    this.log(warm ? 'whatsapp.takeover' : 'whatsapp.owner', {
      since: this.ownedSince.toISOString(),
      previousHeartbeatAt: beat === null ? null : new Date(beat).toISOString(),
    });
    await this.open();
    this.startTimers();
    return true;
  }

  /** Close the socket and give the lock back. Safe to call twice, and safe to call when not the owner. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    this.stopTimers();
    this.closeSocket();
    const client = this.lockClient;
    this.lockClient = null;
    if (client) {
      try {
        await client.query('select pg_advisory_unlock($1)', [WHATSAPP_SOCKET_LOCK_KEY]);
      } catch (error) {
        // The connection is going away anyway, and a lock held by a dropped connection is released by
        // Postgres. Losing the unlock is not a reason to keep the process from stopping.
        this.log('whatsapp.unlock_failed', { message: (error as Error).message });
      } finally {
        client.release();
      }
    }
    this.log('whatsapp.released', {
      since: this.ownedSince?.toISOString() ?? null,
      heldMs: this.ownedSince ? Date.now() - this.ownedSince.getTime() : null,
    });
    this.ownedSince = null;
  }

  /**
   * Unlink: tell WhatsApp, then forget the credentials.
   *
   * The order matters. Logging out first means the number stops being connected on WhatsApp's side even
   * if the local delete fails; forgetting the credentials first would leave the account linked on their
   * side with nothing here that can log it out.
   */
  async unlink(): Promise<void> {
    const socket = this.socket;
    if (socket) {
      try {
        await socket.logout('unlinked from the ZMarketeer console');
      } catch (error) {
        this.log('whatsapp.logout_failed', { message: (error as Error).message });
      }
    }
    this.closeSocket();
    await this.deps.sessions.clearLink(new Date());
    this.log('whatsapp.unlinked');
  }

  /** Whether this process is the owner right now. */
  isOwner(): boolean {
    return this.lockClient !== null;
  }

  private async open(): Promise<void> {
    const generation = ++this.generation;
    try {
      const auth = new DbAuthState(this.deps.sessions);
      const state = await auth.load();
      this.auth = auth;
      const socket = this.deps.connect(state);
      this.socket = socket;
      socket.ev.on('creds.update', (() => {
        if (generation !== this.generation) return;
        void auth.saveCreds().catch((error: Error) => this.log('whatsapp.creds_save_failed', { message: error.message }));
      }) as never);
      socket.ev.on('connection.update', ((update: ConnectionUpdate) => {
        void this.onConnectionUpdate(generation, update);
      }) as never);
      socket.ev.on('messages.upsert', ((event: MessagesUpsert) => {
        void this.onMessagesUpsert(generation, event);
      }) as never);
      socket.ev.on('messages.update', ((events: MessagesUpdate[]) => {
        void this.onMessagesUpdate(generation, events);
      }) as never);
      this.log('whatsapp.connecting', { generation });
    } catch (error) {
      this.log('whatsapp.connect_failed', { message: (error as Error).message });
      this.scheduleReconnect();
    }
  }

  private async onConnectionUpdate(generation: number, update: ConnectionUpdate): Promise<void> {
    // An event from a socket that has already been replaced is history, not news: writing it would let a
    // dying socket report a state the live one has moved past.
    if (generation !== this.generation || this.stopping) return;
    try {
      if (update.qr) {
        const imageDataUrl = await this.deps.qrToDataUrl(update.qr);
        if (generation !== this.generation) return;
        const expiresAt = new Date(Date.now() + (this.deps.qrTtlMs ?? WHATSAPP_QR_TTL_MS));
        await this.deps.sessions.writeQr(imageDataUrl, expiresAt);
        this.log('whatsapp.qr', { expiresAt: expiresAt.toISOString() });
        return;
      }
      if (update.connection === 'open') {
        this.reconnectAttempt = 0;
        // The number comes from the credentials the library just registered, never from configuration:
        // a link is to the number WhatsApp paired, and that is the only number the console may show.
        const phone = this.auth?.registeredPhone() ?? null;
        await this.deps.sessions.markLinked(this.auth?.currentCreds() ?? null, phone ?? '', new Date());
        this.log('whatsapp.linked', { phoneNumber: phone });
        return;
      }
      if (update.connection === 'close') {
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === 401 || statusCode === 403;
        // A cycle that ended because nobody scanned is the normal state of an unpaired number, not a
        // failure: resetting the backoff means the next code arrives in two seconds rather than up to a
        // minute, which is the window the console would otherwise be showing an expired code through.
        const cycleEnded = statusCode === WHATSAPP_QR_CYCLE_ENDED_STATUS;
        if (cycleEnded) this.reconnectAttempt = 0;
        this.log('whatsapp.closed', { statusCode: statusCode ?? null, loggedOut, cycleEnded });
        this.socket = null;
        if (loggedOut) {
          // WhatsApp has ended the link; the stored credentials are dead weight and the console must say
          // the number needs pairing again rather than drawing a link that no longer exists.
          await this.deps.sessions.clearLink(new Date(), 'logged out by WhatsApp');
          return;
        }
        this.scheduleReconnect();
      }
    } catch (error) {
      this.log('whatsapp.update_failed', { message: (error as Error).message });
    }
  }

  /**
   * Every message the library hands over, written down before anything else happens to it.
   *
   * The line comes from the credentials WhatsApp registered, because that is the number the message
   * actually crossed; the session row is the fallback for the moment between a reconnect and the credentials
   * being saved. When neither can name a line the message is not stored and the log says so - a row whose
   * line is unknown would be a message attributed to whatever number is linked next.
   *
   * A failure to store one message is logged and does not stop the rest: a store that throws on one odd
   * payload must not lose the four messages behind it, and the log is where the gap becomes visible.
   */
  /**
   * The edits WhatsApp reports, written down before anything else happens to them.
   *
   * The rule is the one the store already follows: a message that changed is a fact, and the record has to say
   * what it said before. An edit for a message this deployment never stored is stored as an orphan rather than
   * dropped - the alternative is a thread that cannot say it changed - and one bad entry does not stop the rest,
   * for the same reason a bad upsert does not: the entries behind it are people's words.
   */
  /**
   * One `messages.update` event, dispatched per entry.
   *
   * The event is an array of `{ key, update }` entries and a single array can carry both a delivery
   * acknowledgement (`update.status`), an edit (`update.message.protocolMessage.editedMessage`) or a revoke
   * (`update.message.protocolMessage.type === 0`). Deciding
   * once for the whole event would mean one of the two is dropped whenever they arrive together, so each entry
   * is read for each kind of change and an entry that is neither is left to whoever owns it.
   */
  private async onMessagesUpsert(generation: number, event: MessagesUpsert): Promise<void> {
    if (generation !== this.generation || this.stopping) return;
    const messages = event.messages ?? [];
    if (messages.length === 0) return;
    const lineNumber = this.auth?.registeredPhone() ?? (await this.deps.sessions.row().catch(() => undefined))?.phoneNumber ?? null;
    if (!lineNumber) {
      this.log('whatsapp.messages_without_line', { count: messages.length, reason: 'no linked number to attribute them to' });
      return;
    }
    let stored = 0;
    let duplicates = 0;
    let skipped = 0;
    for (const message of messages) {
      try {
        const { inserted, row } = await this.deps.messages.recordInbound(lineNumber, message);
        if (!row) skipped += 1;
        else if (inserted) stored += 1;
        else duplicates += 1;
      } catch (error) {
        this.log('whatsapp.message_store_failed', {
          lineNumber,
          providerMessageId: message.key?.id ?? null,
          message: (error as Error).message,
        });
      }
    }
    // One line per upsert rather than one per message: a reconnect redelivers a page of messages at once,
    // and a log that answered with a hundred lines would hide the one that failed.
    this.log('whatsapp.messages_stored', { lineNumber, received: messages.length, stored, duplicates, skipped });
  }

  private async onMessagesUpdate(generation: number, events: MessagesUpdate[]): Promise<void> {
    if (generation !== this.generation || this.stopping) return;
    const entries = events ?? [];
    if (entries.length === 0) return;
    const lineNumber = this.auth?.registeredPhone() ?? (await this.deps.sessions.row().catch(() => undefined))?.phoneNumber ?? null;
    if (!lineNumber) {
      this.log('whatsapp.update_without_line', { count: entries.length, reason: 'no linked number to attribute it to' });
      return;
    }
    let statuses = 0;
    let stored = 0;
    let orphans = 0;
    let revoked = 0;
    let unknownRevokes = 0;
    for (const entry of entries) {
      const providerMessageId = entry.key?.id ?? null;
      const next = deliveryStatusFromProvider(entry.update?.status ?? null);
      if (providerMessageId && next) {
        try {
          if (await this.deps.messages.markDeliveryStatus(lineNumber, providerMessageId, next)) statuses += 1;
        } catch (error) {
          this.log('whatsapp.status_update_failed', {
            lineNumber,
            providerMessageId,
            status: next,
            message: (error as Error).message,
          });
        }
      }
      const edit = editIn(entry.update);
      // Not every entry is an edit or a revoke: a receipt and a read mark arrive here too, and they are somebody
      // else's to record. Counting what was stored keeps the log honest about what this handler did.
      if (edit) {
        try {
          const outcome = await this.deps.messages.recordEdit(lineNumber, edit);
          if (outcome === 'stored') stored += 1;
          else orphans += 1;
        } catch (error) {
          this.log('whatsapp.edit_store_failed', {
            lineNumber,
            providerMessageId: edit.providerMessageId,
            message: (error as Error).message,
          });
        }
        continue;
      }
      const revoke = revokeIn(entry.update);
      if (!revoke) continue;
      try {
        const outcome = await this.deps.messages.recordRevoke(lineNumber, revoke);
        if (outcome === 'revoked') revoked += 1;
        else unknownRevokes += 1;
      } catch (error) {
        this.log('whatsapp.revoke_store_failed', {
          lineNumber,
          providerMessageId: revoke.providerMessageId,
          message: (error as Error).message,
        });
      }
    }
    if (statuses > 0) this.log('whatsapp.statuses_applied', { lineNumber, statuses });
    if (stored > 0 || orphans > 0) {
      // An orphan is not an error: it is an edit for a message this deployment does not have, and the line says
      // so rather than being buried in a failure count.
      this.log('whatsapp.edits_stored', { lineNumber, stored, orphans });
    }
    if (revoked > 0 || unknownRevokes > 0) {
      this.log('whatsapp.revokes_recorded', { lineNumber, revoked, unknownRevokes });
    }
  }

  /**
   * Send one message and write it down.
   *
   * The row is written from what WhatsApp returned, not from what was asked for: the provider id is the
   * library's answer, and a message the console believes it sent but WhatsApp refused is exactly the case a
   * console must not draw. Answers null when there is no open socket or the send failed, having logged why.
   */
  async send(
    conversationJid: string,
    text: string,
    /**
     * The body to keep, or `null` to keep nothing. A login code is sent with `null`: the row this writes is the
     * console's copy of the conversation, and a live secret does not belong in it - the store would keep a
     * working code for as long as the row lives.
     */
    stored?: { body: string } | null,
  ): Promise<{ providerMessageId: string } | null> {
    const socket = this.socket;
    if (!socket || typeof socket.sendMessage !== 'function') {
      this.log('whatsapp.send_without_socket', { conversationJid });
      return null;
    }
    const lineNumber = this.auth?.registeredPhone() ?? null;
    if (!lineNumber) {
      this.log('whatsapp.send_without_line', { conversationJid });
      return null;
    }
    try {
      const sent = await socket.sendMessage(conversationJid, { text });
      const providerMessageId = sent?.key?.id ?? null;
      if (!providerMessageId) {
        this.log('whatsapp.send_unidentified', { conversationJid });
        return null;
      }
      if (stored !== null) {
        await this.deps.messages.recordOutbound({
          lineNumber,
          conversationJid,
          providerMessageId,
          body: stored?.body ?? text,
        });
      }
      return { providerMessageId };
    } catch (error) {
      this.log('whatsapp.send_failed', { conversationJid, message: (error as Error).message });
      return null;
    }
  }

  private startTimers(): void {
    const heartbeatEvery = this.deps.heartbeatEveryMs ?? WHATSAPP_HEARTBEAT_INTERVAL_MS;
    this.heartbeat = setInterval(() => {
      if (this.stopping) return;
      void this.deps.sessions
        .heartbeat(new Date())
        .catch((error: Error) => this.log('whatsapp.heartbeat_failed', { message: error.message }));
    }, heartbeatEvery);
    this.heartbeat.unref?.();

    const pairEvery = this.deps.pairPollMs ?? WHATSAPP_PAIR_POLL_MS;
    this.pairPoll = setInterval(() => {
      if (this.stopping) return;
      void this.pollPairRequest();
    }, pairEvery);
    this.pairPoll.unref?.();
    const sendEvery = this.deps.sendPollMs ?? WHATSAPP_SEND_POLL_MS;
    this.sendPoll = setInterval(() => {
      if (this.stopping) return;
      void this.pollOutbox();
    }, sendEvery);
    this.sendPoll.unref?.();
  }

  private stopTimers(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.pairPoll) clearInterval(this.pairPoll);
    if (this.sendPoll) clearInterval(this.sendPoll);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeat = null;
    this.pairPoll = null;
    this.sendPoll = null;
    this.reconnectTimer = null;
  }

  /**
   * A pairing request the console left in the row.
   *
   * The api cannot call this process, so the request is a timestamp and this is the poll that answers it.
   * A request that is newer than the last one handled starts a fresh connection, which is what makes the
   * library produce a new code; the same request is never acted on twice, so a console polling its own
   * screen does not churn the link.
   */
  private async pollPairRequest(): Promise<void> {
    try {
      const row = await this.deps.sessions.row();
      // An unlink request is answered before a pairing one: a person who asked to disconnect is not
      // waiting for a code, and starting a pairing first would draw one at the moment they unlinked.
      const unlinkAt = row?.unlinkRequestedAt?.getTime() ?? null;
      if (unlinkAt !== null && (this.handledUnlinkRequestAt === null || unlinkAt > this.handledUnlinkRequestAt)) {
        this.handledUnlinkRequestAt = unlinkAt;
        this.log('whatsapp.unlink_requested', { requestedAt: new Date(unlinkAt).toISOString() });
        await this.unlink();
        return;
      }
      const requestedAt = row?.pairRequestedAt?.getTime() ?? null;
      if (requestedAt === null) return;
      if (this.handledPairRequestAt !== null && requestedAt <= this.handledPairRequestAt) return;
      const qrValid = row?.qrSealed && row.qrExpiresAt && row.qrExpiresAt.getTime() > Date.now();
      this.handledPairRequestAt = requestedAt;
      if (qrValid) return;
      this.log('whatsapp.pair_requested', { requestedAt: new Date(requestedAt).toISOString() });
      this.closeSocket();
      await this.open();
    } catch (error) {
      this.log('whatsapp.pair_poll_failed', { message: (error as Error).message });
    }
  }

  /**
   * A message the console asked for, sent and written down.
   *
   * The api cannot call this process, so the request is a row and this is the poll that answers it. The row is
   * claimed before the send, which is what makes a second poller - a worker that restarted before the old one
   * finished dying - stand down instead of sending the same sentence twice.
   *
   * A send that fails is marked failed with the reason rather than retried here. WhatsApp refusing a message is
   * usually a fact about the number (not on WhatsApp, blocked, logged out), and a poll that retried every two
   * seconds would turn one refusal into a stream of them. A send that throws before WhatsApp answers is the
   * same row with the error on it, and a person decides.
   */
  private async pollOutbox(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      // A row left in SENDING is a worker that died between the claim and the answer. Swept first, so it is
      // marked unconfirmed instead of being read as in-flight forever.
      const swept = await this.deps.outbox.sweepStaleSending();
      if (swept > 0) this.log('whatsapp.outbox_unconfirmed', { rows: swept });
      // Retention rides on the same poll because it only matters while this process is sending. Once a day
      // is enough for a table that grows by one row per message a person writes.
      if (this.lastPurgeAt === null || Date.now() - this.lastPurgeAt > 24 * 60 * 60 * 1000) {
        this.lastPurgeAt = Date.now();
        const purged = await this.deps.outbox.purgeSent();
        if (purged > 0) this.log('whatsapp.outbox_purged', { rows: purged });
      }
      const lineNumber = this.auth?.registeredPhone() ?? null;
      if (!lineNumber) return;
      const claimed = await this.deps.outbox.claim(lineNumber);
      for (const row of claimed) {
        // A login code is a one-time credential, and `whatsapp_messages` is a table nothing ever deletes. The
        // row stays - that a code went out, to which number and when is the record - but the code itself is
        // stored redacted, because a permanent copy of a working code is a liability, not a record. The key is
        // what says so: the OTP transport is the only writer that prefixes it with `otp:`.
        const stored = row.idempotencyKey.startsWith(OTP_KEY_PREFIX) ? { body: REDACTED_OTP_BODY } : undefined;
        const sent = await this.send(row.conversationJid, row.body, stored);
        if (sent) await this.deps.outbox.markSent(row.id, sent.providerMessageId);
        else await this.deps.outbox.markFailed(row.id, 'SEND_FAILED');
      }
    } catch (error) {
      this.log('whatsapp.outbox_poll_failed', { message: (error as Error).message });
    } finally {
      this.sending = false;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopping) return;
    const delays = this.deps.reconnectDelaysMs ?? WHATSAPP_RECONNECT_DELAYS_MS;
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)]!;
    this.reconnectAttempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      void this.open();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    // A generation bump makes anything this socket still emits stale by construction.
    this.generation += 1;
    try {
      socket.end(undefined);
    } catch {
      // Ending a socket that is already gone is not a failure worth reporting.
    }
  }
}
