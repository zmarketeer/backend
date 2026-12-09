import { createSign } from 'node:crypto';

/**
 * The three values a Google service account is made of, and the only ones a send needs: the project
 * the message belongs to, the identity that signs for it, and the key it signs with.
 */
export type ServiceAccount = { projectId: string; clientEmail: string; privateKey: string };

export type PushMessage = {
  token: string;
  title: string;
  body: string;
  /** Strings only: FCM rejects a data payload that carries a number or a null. */
  data: Record<string, string>;
  /** The Android channel the app created. Without it, Android 8+ files the push under Miscellaneous. */
  channelId: string;
};

/**
 * `deadToken` is the one classification that costs a registration: the provider says this token is
 * gone, so keeping it would fail on every future send. Anything else (a malformed payload, a 500)
 * is our problem and must not unregister somebody's phone.
 */
export type SendResult =
  | { ok: true; messageId: string }
  | { ok: false; status: number; code: string; message: string; deadToken: boolean };

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const sendUrl = (projectId: string) => `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
/** The exchange is one round trip per hour, and a hung connection must not hang a request. */
const TIMEOUT_MS = 10_000;

/**
 * FCM HTTP v1 over plain `fetch` and `node:crypto`, with no SDK: the whole protocol is one signed
 * assertion, one token exchange and one POST per message. The assertion is RS256 over the service
 * account's own private key, which is why the key is configuration and never a file in the repo.
 */
export class FcmClient {
  private cached: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly account: ServiceAccount,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The signed assertion Google exchanges for an access token, valid for an hour. */
  private assertion(at = this.now()): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const issuedAt = Math.floor(at / 1000);
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iss: this.account.clientEmail,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: issuedAt,
      exp: issuedAt + 3600,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.account.privateKey, 'base64url');
    return `${unsigned}.${signature}`;
  }

  /** A cached access token, refreshed a minute before it expires. */
  async accessToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - 60_000 > this.now()) return this.cached.token;
    const res = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: this.assertion(),
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`google token exchange failed: ${res.status} ${text.slice(0, 300)}`);
    const body = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('google token exchange returned no access_token');
    this.cached = { token: body.access_token, expiresAt: this.now() + (body.expires_in ?? 3600) * 1000 };
    return this.cached.token;
  }

  /** The message as FCM v1 wants it. One shape for both platforms: the `apns` block is ignored on
   * Android and the `android` block on iOS, so a send does not need to know which it is talking to. */
  envelope(message: PushMessage) {
    return {
      token: message.token,
      notification: { title: message.title, body: message.body },
      data: message.data,
      android: { priority: 'HIGH', notification: { channelId: message.channelId } },
      apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default' } } },
    };
  }

  async send(message: PushMessage): Promise<SendResult> {
    const accessToken = await this.accessToken();
    const res = await this.fetchImpl(sendUrl(this.account.projectId), {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: this.envelope(message) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (res.ok) {
      const name = (body as { name?: unknown } | null)?.name;
      return { ok: true, messageId: typeof name === 'string' ? name : '' };
    }
    return classifyFailure(res.status, body, text);
  }
}

/** FCM answers a bad token with a detail code, and a bad payload with the same status code. */
function classifyFailure(status: number, body: unknown, raw: string): SendResult {
  const error = (body as { error?: { status?: unknown; message?: unknown; details?: unknown } } | null)?.error;
  const details = Array.isArray(error?.details) ? (error.details as Array<{ errorCode?: unknown }>) : [];
  const detailCode = details.map((d) => d?.errorCode).find((c) => typeof c === 'string') as string | undefined;
  const code = detailCode ?? (typeof error?.status === 'string' ? error.status : 'UNKNOWN');
  const message = typeof error?.message === 'string' ? error.message : raw.slice(0, 300);
  const deadToken = code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || /registration token/i.test(message);
  return { ok: false, status, code, message, deadToken };
}
