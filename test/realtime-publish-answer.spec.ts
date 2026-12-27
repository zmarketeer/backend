import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A 200 is not a delivery.
 *
 * Centrifugo answers API-level failures with `200 OK` and an `error` in the body — its docs say the server API "does
 * not return its errors as transport-level errors". The publish path checked only the status, so a rejected publish
 * has been indistinguishable from a delivered one: the realtime layer could be down and report nothing at all.
 *
 * These tests hold the two halves of the fix and, just as important, the thing it must not do: log, never throw.
 */
const config = {
  CENTRIFUGO_API_URL: 'http://infra-centrifugo:8000/api',
  CENTRIFUGO_API_KEY: 'test-key',
  CENTRIFUGO_WS_URL: 'wss://example.test/connection/websocket',
  CENTRIFUGO_TOKEN_SECRET: 'test-secret',
};

vi.mock('../src/config.js', () => ({ loadConfig: () => config }));

const { ChatRealtimeService } = await import('../src/modules/chat/chat.realtime.js');

describe('publishing to the realtime layer', () => {
  const service = new ChatRealtimeService();
  const warn = vi.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn');

  beforeEach(() => {
    warn.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says nothing when the publish is accepted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ result: {} }), { status: 200 })));
    await service.publish('chat:conv:1', { type: 'message' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('names the rejection when the body carries an error under a 200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 100, message: 'internal error' } }), { status: 200 })),
    );
    await service.publish('chat:conv:1', { type: 'message' });
    // The line that was missing: without it a rejected publish looked exactly like a delivered one.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('CENTRIFUGO_PUBLISH_REJECTED');
    expect(String(warn.mock.calls[0][0])).toContain('100');
  });

  it('still reports a transport failure with its status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 400 })));
    await service.publish('chat:conv:1', { type: 'message' });
    expect(String(warn.mock.calls[0][0])).toContain('CENTRIFUGO_PUBLISH_FAILED');
    expect(String(warn.mock.calls[0][0])).toContain('400');
  });

  it('never throws, so a rejected publish cannot turn a delivered message into a 500', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 100 } }), { status: 200 })));
    await expect(service.publish('chat:conv:1', { type: 'message' })).resolves.toBeUndefined();

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await expect(service.publish('chat:conv:1', { type: 'message' })).resolves.toBeUndefined();

    // A body that is not JSON at all must not become an exception either.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })));
    await expect(service.publish('chat:conv:1', { type: 'message' })).resolves.toBeUndefined();
  });
});
