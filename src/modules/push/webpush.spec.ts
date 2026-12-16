import { describe, expect, it, vi } from 'vitest';
import { classifyFailure, payloadOf, vapidFrom, WebPushClient, type WebPushTarget } from './webpush.js';

const target: WebPushTarget = { endpoint: 'https://push.example/ep-1', keys: { p256dh: 'p'.repeat(20), auth: 'a'.repeat(20) } };
const keys = { publicKey: 'pub', privateKey: 'priv', subject: 'mailto:ops@example.com' };

function failure(statusCode: number, body = '', code = '') {
  return Object.assign(new Error(body || 'push failed'), { statusCode, body, code });
}

describe('vapidFrom', () => {
  it('is null when the deployment has no pair, which is a build without web push', () => {
    expect(vapidFrom({ PUSH_VAPID_PUBLIC_KEY: '', PUSH_VAPID_PRIVATE_KEY: '', PUSH_VAPID_SUBJECT: '' } as never)).toBeNull();
    expect(vapidFrom({ PUSH_VAPID_PUBLIC_KEY: 'pub', PUSH_VAPID_PRIVATE_KEY: '', PUSH_VAPID_SUBJECT: '' } as never)).toBeNull();
  });

  it('keeps a configured subject and falls back to the house address', () => {
    expect(vapidFrom({ PUSH_VAPID_PUBLIC_KEY: 'pub', PUSH_VAPID_PRIVATE_KEY: 'priv', PUSH_VAPID_SUBJECT: 'https://zmarketeer.com' } as never)?.subject).toBe('https://zmarketeer.com');
    expect(vapidFrom({ PUSH_VAPID_PUBLIC_KEY: 'pub', PUSH_VAPID_PRIVATE_KEY: 'priv', PUSH_VAPID_SUBJECT: '' } as never)?.subject).toBe('mailto:no-reply@oktomart.com');
  });
});

describe('payloadOf', () => {
  it('carries the three fields the service worker reads', () => {
    const payload = JSON.parse(payloadOf({ title: 'عرض جديد', body: 'وصلك عرض', url: '/', data: { notificationId: 'n1' } }));
    expect(payload).toMatchObject({ title: 'عرض جديد', body: 'وصلك عرض', url: '/', data: { notificationId: 'n1' } });
  });
});

describe('WebPushClient', () => {
  it('sends the payload to the endpoint with the VAPID pair and a day of TTL', async () => {
    const sendImpl = vi.fn(async (_target: WebPushTarget, _payload: string, _options: { TTL: number; vapid: typeof keys }) => ({ statusCode: 201 }));
    const client = new WebPushClient(keys, sendImpl);
    const result = await client.send(target, { title: 't', body: 'b', url: '/', data: {} });
    expect(result).toEqual({ ok: true, status: 201 });
    expect(sendImpl).toHaveBeenCalledTimes(1);
    const [, payload, options] = sendImpl.mock.calls[0];
    expect(JSON.parse(payload).title).toBe('t');
    expect(options).toMatchObject({ TTL: 86_400, vapid: keys });
  });

  it('revokes nothing when our own keys are refused', async () => {
    const client = new WebPushClient(keys, async () => {
      throw failure(403, 'VAPID credentials rejected');
    });
    const result = await client.send(target, { title: 't', body: 'b', url: '/', data: {} });
    expect(result).toMatchObject({ ok: false, status: 403, deadSubscription: false });
  });

  it('calls a gone subscription dead, which is the one failure that costs a registration', async () => {
    for (const status of [404, 410]) {
      const client = new WebPushClient(keys, async () => {
        throw failure(status, 'subscription is gone');
      });
      const result = await client.send(target, { title: 't', body: 'b', url: '/', data: {} });
      expect(result).toMatchObject({ ok: false, status, deadSubscription: true });
    }
  });

  it('does not treat a rate limit as a dead subscription', () => {
    expect(classifyFailure(failure(429, 'too many requests'))).toMatchObject({ ok: false, status: 429, deadSubscription: false });
  });

  it('keeps the message short enough to read in a log line', () => {
    const result = classifyFailure(failure(500, 'x'.repeat(1000)));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message.length).toBeLessThanOrEqual(300);
  });
});
