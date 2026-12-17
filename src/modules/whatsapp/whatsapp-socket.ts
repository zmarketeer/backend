import type { Pool, PoolClient } from 'pg';
import type { AuthenticationState } from '@whiskeysockets/baileys';
import type { WhatsAppSessionService } from './whatsapp-session.service.js';
import { DbAuthState } from './whatsapp-auth-state.js';
import { whatsappJid, type WhatsAppOutbox } from './whatsapp-outbox.js';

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

/** The advisory lock a socket owner holds. Any stable number works; it only has to be ours alone. */
export const WHATSAPP_SOCKET_LOCK_KEY = 812_301_001;

/** How often the socket says it is alive. The console treats a beat older than a minute as gone. */
export const WHATSAPP_HEARTBEAT_INTERVAL_MS = 15_000;

/** How often the row is read for a pairing request the console left there. */
export const WHATSAPP_PAIR_POLL_MS = 3_000;

/** How long a code the socket produced is drawn before the console should ask for another. */
export const WHATSAPP_QR_TTL_MS = 60_000;

/** How often the worker looks for a queued message. */
export const WHATSAPP_OUTBOX_POLL_MS = 3_000;

/** How many queued messages one poll sends, so a backlog cannot hold the loop. */
const WHATSAPP_OUTBOX_BATCH = 5;

/** Reconnect backoff after a drop that was not a logout: fast at first, then patient. */
export const WHATSAPP_RECONNECT_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/** Enough of Baileys' socket to run it and to stand in for it in a test. */
export type WhatsAppSocketLike = {
  ev: { on: (event: string, handler: (arg: never) => void) => unknown };
  logout: (message?: string) => Promise<void>;
  end: (error?: Error) => void;
  ws?: { close: () => void };
  /** Present on the real library and on the stand-in the tests use: this is how a message leaves. */
  sendMessage?: (jid: string, content: { text: string }) => Promise<unknown>;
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
  /** The library, behind a seam so the whole lifecycle can be tested without a phone. */
  connect: (auth: AuthenticationState) => WhatsAppSocketLike;
  /** Turns the library's QR payload into something a console can draw. */
  qrToDataUrl: (payload: string) => Promise<string>;
  heartbeatEveryMs?: number;
  pairPollMs?: number;
  /** How often the worker looks for a message the api queued. */
  outboxPollMs?: number;
  /** The queue the api writes to. Absent in a test that only exercises the link. */
  outbox?: WhatsAppOutbox;
  qrTtlMs?: number;
  reconnectDelaysMs?: number[];
  log?: (event: string, detail?: Record<string, unknown>) => void;
};

const defaultLog = (event: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...detail }));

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
  private outboxPoll: NodeJS.Timeout | null = null;
  /** Whether the library has told us the link is open. Messages are only sent while it is. */
  private linked = false;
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
        this.linked = true;
        await this.deps.sessions.markLinked(this.auth?.currentCreds() ?? null, phone ?? '', new Date());
        this.log('whatsapp.linked', { phoneNumber: phone });
        return;
      }
      if (update.connection === 'close') {
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === 401 || statusCode === 403;
        this.log('whatsapp.closed', { statusCode: statusCode ?? null, loggedOut });
        this.socket = null;
        this.linked = false;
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

    const outboxEvery = this.deps.outboxPollMs ?? WHATSAPP_OUTBOX_POLL_MS;
    this.outboxPoll = setInterval(() => {
      if (this.stopping) return;
      void this.drainOutbox();
    }, outboxEvery);
    this.outboxPoll.unref?.();
  }

  private stopTimers(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.pairPoll) clearInterval(this.pairPoll);
    if (this.outboxPoll) clearInterval(this.outboxPoll);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeat = null;
    this.pairPoll = null;
    this.outboxPoll = null;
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
   * Send what the api queued, one row at a time.
   *
   * Only while the link is open: a row claimed and not sent would have to be handed back, and a queue that
   * quietly loses a code is worse than one that waits. So a closed link leaves the rows QUEUED, the api's
   * waiter times out, and the dispatcher falls back to email - which is the honest outcome, not a pretend send.
   */
  private async drainOutbox(): Promise<void> {
    const outbox = this.deps.outbox;
    if (!outbox || !this.linked || !this.socket) return;
    for (let sent = 0; sent < WHATSAPP_OUTBOX_BATCH; sent += 1) {
      const row = await outbox.claimNext();
      if (!row) return;
      const jid = whatsappJid(row.toPhone);
      if (!jid) {
        await outbox.markFailed(row.id, 'BAD_ADDRESS', 'this phone number cannot be turned into a WhatsApp address');
        continue;
      }
      try {
        if (!this.socket.sendMessage) throw new Error('this socket cannot send messages');
        await this.socket.sendMessage(jid, { text: row.body });
        await outbox.markSent(row.id);
        this.log('whatsapp.sent', { outboxId: row.id });
      } catch (error) {
        const message = (error as Error).message;
        await outbox.markFailed(row.id, 'SEND_FAILED', message);
        this.log('whatsapp.send_failed', { outboxId: row.id, message });
      }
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
