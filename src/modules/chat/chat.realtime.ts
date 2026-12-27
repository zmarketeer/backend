import { Logger, Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { loadConfig } from '../../config.js';
import { publicSocketUrl, socketUpgradeTarget } from './realtime-socket.js';

/**
 * The realtime half of chat, over the Centrifugo instance the platform already runs.
 *
 * Two jobs and no third: publish an event to the channels a conversation lives on, and hand a browser
 * or the app a token that lets it subscribe to exactly the channels that person may read. The
 * database stays the source of truth, so a client that misses an event re-reads the thread over HTTP:
 * a dropped socket costs freshness and never a message.
 */

/** `chat:` is the namespace in infra/centrifugo/config.json; the rest says what the channel carries. */
export const conversationChannel = (conversationId: string) => `chat:conv:${conversationId}`;

/**
 * One personal channel per user. It is what tells somebody a conversation they have never opened
 * exists: a channel per conversation cannot announce the first message in a conversation nobody is
 * subscribed to yet.
 */
export const userChannel = (userId: string) => `chat:user:${userId}`;

const base64url = (value: Buffer | string) =>
  Buffer.from(value)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

/**
 * The connection JWT Centrifugo accepts: HS256 over the same secret the server is configured with.
 * `channels` is the grant list and it is the whole security story, because the namespace sets
 * `allow_subscribe_for_client: false`: a client can subscribe to the channels its own token names and
 * to nothing else. So the token is minted from the threads the person can actually read, never from
 * a wildcard that would let a signed-in influencer subscribe to somebody else's conversation.
 */
export function signConnectionToken(
  secret: string,
  input: { sub: string; channels: string[]; ttlSeconds?: number; now?: number },
): string {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({ sub: input.sub, channels: input.channels, iat: now, exp: now + (input.ttlSeconds ?? 3600) }),
  );
  const signature = base64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${signature}`;
}

@Injectable()
export class ChatRealtimeService {
  private readonly logger = new Logger('chat-realtime');
  private readonly config = loadConfig();

  /** An empty API key is a deployment without the socket layer, not a crash: publishing is a no-op. */
  get enabled(): boolean {
    return Boolean(this.config.CENTRIFUGO_API_URL && this.config.CENTRIFUGO_API_KEY);
  }

  /** The public host a deployment names explicitly. Empty means "the host the request arrived on". */
  get websocketUrl(): string | null {
    return this.config.CENTRIFUGO_WS_URL || null;
  }

  /** Where the API forwards the upgrade inside the compose network. Null when no server URL is configured. */
  get socketTarget(): { host: string; port: number } | null {
    return socketUpgradeTarget(this.config.CENTRIFUGO_API_URL);
  }

  /**
   * The socket URL this caller should open: the configured one, or this deployment's own host, which is what
   * lets a socket exist without a second domain.
   */
  publicUrl(headers: { proto?: string; host?: string }): string | null {
    return publicSocketUrl({ env: this.config.CENTRIFUGO_WS_URL, proto: headers.proto, host: headers.host });
  }

  /** Null when no token secret is configured: the surfaces then read over HTTP alone. */
  connectionToken(userId: string, channels: string[]): string | null {
    if (!this.config.CENTRIFUGO_TOKEN_SECRET) return null;
    return signConnectionToken(this.config.CENTRIFUGO_TOKEN_SECRET, { sub: userId, channels });
  }

  /**
   * Best effort, like the notification journal: the message is committed before this runs, so a
   * socket that is down must not turn a delivered message into a 500. The failure is logged with a
   * stable marker, so a broken realtime path can be counted instead of hunted for.
   */
  async publish(channel: string, data: unknown): Promise<void> {
    if (!this.enabled) return;
    try {
      const response = await fetch(`${this.config.CENTRIFUGO_API_URL.replace(/\/+$/, '')}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.config.CENTRIFUGO_API_KEY },
        body: JSON.stringify({ channel, data }),
      });
      if (!response.ok) {
        this.logger.warn(`CENTRIFUGO_PUBLISH_FAILED ${channel} :: HTTP ${response.status}`);
        return;
      }
      // A 200 is not a delivery. Centrifugo answers API-level failures with `200 OK` and an `error` in the body - its
      // own docs say the server API "does not return its errors as transport-level errors" - so a publish that was
      // rejected has been indistinguishable from one that was delivered since this was written. Read the body and
      // say so. Log only: a publish that throws here would turn a quiet degradation into a broken chat, and the
      // message is already committed by the time this runs.
      const answer = (await response.json().catch(() => null)) as { error?: { code?: number; message?: string } } | null;
      if (answer?.error) {
        this.logger.warn(`CENTRIFUGO_PUBLISH_REJECTED ${channel} :: ${answer.error.code ?? 'no code'} ${answer.error.message ?? 'no message'}`);
      }
    } catch (error) {
      this.logger.warn(`CENTRIFUGO_PUBLISH_FAILED ${channel} :: ${(error as Error).message}`);
    }
  }
}
