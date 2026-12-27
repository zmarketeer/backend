import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import type { LoggerService } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  attachSocketProxy,
  publicSocketUrl,
  realtimeTokenView,
  SOCKET_PATH,
  socketUpgradeTarget,
} from '../src/modules/chat/realtime-socket.js';

/**
 * The socket the product never had.
 *
 * Chat has been served over HTTP reads alone, and the door that was supposed to open a socket answered
 * `enabled: true` with `url: null` - a socket no client could open, advertised to every surface. These tests hold
 * the three things that make it real: a URL a browser can dial on the API's own host, an honest answer when the
 * deployment cannot offer one, and a proxy that carries the upgrade to Centrifugo and pipes the frames both ways.
 */

const silent = (): LoggerService & { warn: ReturnType<typeof vi.fn> } => {
  const warn = vi.fn();
  return { warn, log: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn(), fatal: vi.fn() } as never;
};

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const listen = async (server: Server): Promise<number> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
};

/** A stand-in for Centrifugo's client endpoint: completes the handshake, says hello, and records what arrives. */
function fakeCentrifugo() {
  const received: Buffer[] = [];
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1')
      .update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // One unmasked text frame: the client's own frame parser is not what is under test, the pipe is.
    socket.write(Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f]));
    socket.on('data', (chunk: Buffer) => received.push(chunk));
  });
  return { server, received };
}

type UpgradeResult = { status: number; socket?: import('node:net').Socket; data?: Buffer };

const upgrade = (port: number, path: string): Promise<UpgradeResult> =>
  new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (res, socket, head) => {
      resolve({ status: res.statusCode ?? 0, socket, data: head });
    });
    req.on('response', (res) => resolve({ status: res.statusCode ?? 0 }));
    req.on('error', reject);
    req.end();
  });

describe('the URL a client is told to open', () => {
  it('derives the socket host from the request, so no second domain is needed', () => {
    expect(publicSocketUrl({ proto: 'https', host: 'api.oktomart.com' })).toBe(
      'wss://api.oktomart.com/connection/websocket',
    );
  });

  it('takes the first hop of a forwarded proto, because that is the one the browser used', () => {
    expect(publicSocketUrl({ proto: 'https,http', host: 'api.oktomart.com' })).toBe(
      'wss://api.oktomart.com/connection/websocket',
    );
  });

  it('is plain ws on a plain-http caller, which is the truth for that caller', () => {
    expect(publicSocketUrl({ proto: 'http', host: 'localhost:3000' })).toBe('ws://localhost:3000/connection/websocket');
  });

  it('lets an explicit CENTRIFUGO_WS_URL win, so a separate host is still possible', () => {
    expect(publicSocketUrl({ env: 'wss://ws.example.test/connection/websocket', proto: 'https', host: 'api.test' })).toBe(
      'wss://ws.example.test/connection/websocket',
    );
  });

  it('answers null rather than a hostless URL', () => {
    expect(publicSocketUrl({ proto: 'https' })).toBeNull();
  });
});

describe('where the upgrade is forwarded', () => {
  it('takes host and port from the server API URL the publish path already uses', () => {
    expect(socketUpgradeTarget('http://infra-centrifugo:8000/api')).toEqual({ host: 'infra-centrifugo', port: 8000 });
  });

  it('defaults the port from the scheme and refuses anything unusable', () => {
    expect(socketUpgradeTarget('https://centrifugo.example.test/api')).toEqual({
      host: 'centrifugo.example.test',
      port: 443,
    });
    expect(socketUpgradeTarget('')).toBeNull();
    expect(socketUpgradeTarget('not a url')).toBeNull();
  });
});

describe('what the token door may claim', () => {
  const target = { host: 'infra-centrifugo', port: 8000 };

  it('is enabled only when there is a token, a URL a client can dial, and somewhere to forward it', () => {
    expect(realtimeTokenView({ token: 'jwt', url: 'wss://api.oktomart.com/connection/websocket', target })).toEqual({
      enabled: true,
      reason: null,
    });
  });

  it('says off and why, instead of advertising a socket it cannot offer', () => {
    expect(realtimeTokenView({ token: null, url: 'wss://api.test/connection/websocket', target })).toEqual({
      enabled: false,
      reason: 'NO_TOKEN_SECRET',
    });
    expect(realtimeTokenView({ token: 'jwt', url: null, target })).toEqual({ enabled: false, reason: 'NO_SOCKET_URL' });
    expect(realtimeTokenView({ token: 'jwt', url: 'wss://api.test/connection/websocket', target: null })).toEqual({
      enabled: false,
      reason: 'NO_UPSTREAM',
    });
  });
});

describe('the upgrade proxy', () => {
  it('carries the handshake to Centrifugo and pipes frames both ways', async () => {
    const upstream = fakeCentrifugo();
    const upstreamPort = await listen(upstream.server);
    const proxy = createServer((_req, res) => {
      res.writeHead(200);
      res.end('http');
    });
    attachSocketProxy(proxy as never, {
      apiUrl: `http://127.0.0.1:${upstreamPort}/api`,
      logger: silent(),
    });
    const proxyPort = await listen(proxy);

    const result = await upgrade(proxyPort, SOCKET_PATH);
    expect(result.status).toBe(101);
    expect(result.socket).toBeDefined();

    // Upstream -> client: the hello frame arrives through the pipe. It can arrive with the 101 itself, which node
    // hands back as `head`, so the buffered bytes count as the greeting before waiting for more.
    const greeting =
      (result.data?.length ?? 0) >= 7
        ? result.data!
        : await new Promise<Buffer>((resolve) => {
            const chunks: Buffer[] = [];
            result.socket!.on('data', (chunk: Buffer) => {
              chunks.push(chunk);
              if (Buffer.concat(chunks).length >= 7) resolve(Buffer.concat(chunks));
            });
          });
    expect(greeting.subarray(2, 7).toString()).toBe('hello');

    // Client -> upstream: what the client writes reaches Centrifugo.
    result.socket!.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(Buffer.concat(upstream.received).length).toBeGreaterThan(0);

    result.socket!.destroy();
  });

  it('forwards nothing else on the host, so the API cannot be turned into an open relay', async () => {
    const upstream = fakeCentrifugo();
    const upstreamPort = await listen(upstream.server);
    const proxy = createServer((_req, res) => {
      res.writeHead(200);
      res.end('http');
    });
    attachSocketProxy(proxy as never, { apiUrl: `http://127.0.0.1:${upstreamPort}/api`, logger: silent() });
    const proxyPort = await listen(proxy);

    const result = await upgrade(proxyPort, '/api/publish');
    expect(result.status).toBe(404);
  });

  it('stays closed, and says so, when no Centrifugo URL is configured', async () => {
    const logger = silent();
    const proxy = createServer((_req, res) => {
      res.writeHead(200);
      res.end('http');
    });
    attachSocketProxy(proxy as never, { apiUrl: '', logger });
    const proxyPort = await listen(proxy);

    expect(String(logger.warn.mock.calls[0][0])).toContain('REALTIME_PROXY_OFF');
    const result = await upgrade(proxyPort, SOCKET_PATH);
    // No upgrade listener at all: node answers the request itself rather than leaving it hanging.
    expect(result.status).not.toBe(101);
  });
});
