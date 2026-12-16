import { sendNotification, setVapidDetails } from 'web-push';
import type { AppConfig } from '../../config.js';

/**
 * Web push, sent straight to the browser's own push service.
 *
 * The native path signed a Google assertion and addressed a device token; here the "token" is the
 * endpoint URL the browser handed us, the message is encrypted to that browser's keys (RFC 8291),
 * and the request carries a VAPID token that names our server. All three of those are protocol
 * details that are easy to get subtly wrong, which is why this is the one place the app leans on
 * the reference implementation instead of hand-rolling the crypto.
 */

export type WebPushTarget = { endpoint: string; keys: { p256dh: string; auth: string } };

/** What the service worker's `push` handler reads: title, body, and the screen a tap opens. */
export type WebPushMessage = { title: string; body: string; url: string; data: Record<string, string> };

/**
 * `deadSubscription` is the only failure that costs a registration: the push service says this
 * endpoint is gone (404, or 410 after a browser was wiped), so keeping it would fail forever.
 * Anything else (a 429, a 5xx, a bad key) is our problem or a passing one, and the row stays.
 */
export type WebPushResult =
  | { ok: true; status: number }
  | { ok: false; status: number; code: string; message: string; deadSubscription: boolean };

export type VapidKeys = { publicKey: string; privateKey: string; subject: string };

const TIMEOUT_MS = 10_000;
/** A day of retries at the push service: a phone that was off overnight still gets the alert. */
const TTL_SECONDS = 86_400;

/** The keys, from configuration, or null when the deployment has not been given them. */
export function vapidFrom(cfg: AppConfig): VapidKeys | null {
  const publicKey = cfg.PUSH_VAPID_PUBLIC_KEY.trim();
  const privateKey = cfg.PUSH_VAPID_PRIVATE_KEY.trim();
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: cfg.PUSH_VAPID_SUBJECT.trim() || 'mailto:no-reply@oktomart.com' };
}

/** The payload the worker parses. A string, because that is what the protocol carries. */
export function payloadOf(message: WebPushMessage): string {
  return JSON.stringify(message);
}

export class WebPushClient {
  constructor(
    private readonly keys: VapidKeys,
    /** Injected so the classification below is testable without a push service. */
    private readonly sendImpl: (target: WebPushTarget, payload: string, options: { TTL: number; vapid: VapidKeys }) => Promise<{ statusCode: number }> = (target, payload, options) => {
      // v4 is ESM with named exports, and these two are its whole surface for a send.
      setVapidDetails(options.vapid.subject, options.vapid.publicKey, options.vapid.privateKey);
      return sendNotification(target, payload, { TTL: options.TTL, timeout: TIMEOUT_MS }) as Promise<{ statusCode: number }>;
    },
  ) {}

  get publicKey() {
    return this.keys.publicKey;
  }

  async send(target: WebPushTarget, message: WebPushMessage): Promise<WebPushResult> {
    try {
      const response = await this.sendImpl(target, payloadOf(message), { TTL: TTL_SECONDS, vapid: this.keys });
      return { ok: true, status: response?.statusCode ?? 201 };
    } catch (err) {
      return classifyFailure(err);
    }
  }
}

/**
 * A push service answers a request it will never accept with 404 (no such subscription) or 410
 * (this one is gone). Both mean the endpoint must be revoked; a 401/403 means our VAPID keys are
 * wrong, and revoking somebody's browser for our own misconfiguration would be the worst outcome.
 */
export function classifyFailure(err: unknown): WebPushResult {
  const error = err as { statusCode?: number; code?: string; body?: unknown; message?: string };
  const status = typeof error?.statusCode === 'number' ? error.statusCode : 0;
  const body = typeof error?.body === 'string' ? error.body : '';
  const message = (body || error?.message || 'web push failed').slice(0, 300);
  const deadSubscription = status === 404 || status === 410;
  return { ok: false, status, code: error?.code ?? String(status), message, deadSubscription };
}
