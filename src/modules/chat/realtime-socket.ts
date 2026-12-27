import { connect } from 'node:net';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import type { LoggerService } from '@nestjs/common';

/**
 * The socket a browser opens, served from the API's own host.
 *
 * Centrifugo listens on the compose network, which no browser can reach, and a second public domain for it
 * is an infrastructure change the product does not need: the API already answers on a TLS host that a
 * browser trusts, so it forwards the websocket upgrade to the Centrifugo client endpoint and the socket
 * arrives on the same origin as the rest of the API.
 *
 * Nothing here is chat-specific beyond the path it forwards to. One target, one path, and a connection cap
 * so that a public upgrade endpoint cannot be used to exhaust the container.
 */

/** Centrifugo's default client endpoint. The API forwards this path and no other. */
export const SOCKET_PATH = '/connection/websocket';

/**
 * Where the client endpoint lives, derived from the server API URL: same host and port, different path.
 *
 * Deriving it is deliberate. CENTRIFUGO_API_URL already has to name the instance for publishing to work, and
 * a second hand-kept host would be one more value that can drift from the one the API actually talks to.
 */
export function socketUpgradeTarget(apiUrl: string): { host: string; port: number } | null {
  const raw = (apiUrl ?? '').trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!url.hostname) return null;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return Number.isFinite(port) && port > 0 ? { host: url.hostname, port } : null;
}

/**
 * The URL a client opens. An explicit CENTRIFUGO_WS_URL wins; otherwise it is the request's own host.
 *
 * The request-derived case is what makes this work without an infrastructure change: a browser that reached
 * the token route at api.oktomart.com is told wss://api.oktomart.com/connection/websocket, which is the same
 * origin and the same certificate. `x-forwarded-proto` is what the proxy in front terminates TLS with; a
 * direct plain-HTTP call is a `ws` URL, which is the truth for that caller.
 */
export function publicSocketUrl(input: { env?: string; proto?: string; host?: string }): string | null {
  const configured = (input.env ?? '').trim();
  if (configured) return configured;
  const host = (input.host ?? '').trim();
  if (!host) return null;
  const proto = (input.proto ?? '').split(',')[0].trim().toLowerCase();
  const scheme = proto === 'https' || proto === 'wss' ? 'wss' : 'ws';
  return `${scheme}://${host}${SOCKET_PATH}`;
}

/** Why a deployment cannot offer a socket. Reported instead of claiming one. */
export type RealtimeOffReason = 'NO_TOKEN_SECRET' | 'NO_SOCKET_URL' | 'NO_UPSTREAM';

/**
 * What the token door may claim.
 *
 * The door used to answer `enabled: true` whenever a token could be minted, with `url: null` beside it: a
 * socket nobody could open, advertised to every surface. A surface that believes it has a socket debugs the
 * wrong thing, so an unusable deployment now says it is off and why.
 */
export function realtimeTokenView(input: {
  token: string | null;
  url: string | null;
  target: { host: string; port: number } | null;
}): { enabled: boolean; reason: RealtimeOffReason | null } {
  if (!input.token) return { enabled: false, reason: 'NO_TOKEN_SECRET' };
  if (!input.url) return { enabled: false, reason: 'NO_SOCKET_URL' };
  if (!input.target) return { enabled: false, reason: 'NO_UPSTREAM' };
  return { enabled: true, reason: null };
}

/** A ceiling on forwarded sockets, and on one caller's share of them. */
const MAX_SOCKETS = 2000;
const MAX_SOCKETS_PER_CLIENT = 20;

function clientOf(req: IncomingMessage): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return forwarded || req.socket.remoteAddress || 'unknown';
}

/**
 * Forward websocket upgrades on SOCKET_PATH to Centrifugo, and nothing else.
 *
 * The handshake is replayed rather than rebuilt: Centrifugo verifies the client's `Sec-WebSocket-Key` and the
 * upgrade headers, and a handshake assembled here would be a second implementation of a protocol the client
 * already speaks correctly. From the 101 onwards this is two pipes and no parsing.
 */
export function attachSocketProxy(server: Server, options: { apiUrl: string; logger: LoggerService }): void {
  const target = socketUpgradeTarget(options.apiUrl);
  if (!target) {
    options.logger.warn('REALTIME_PROXY_OFF :: CENTRIFUGO_API_URL names no host, so the socket stays closed');
    return;
  }

  let open = 0;
  const perClient = new Map<string, number>();

  const release = (client: string) => {
    open -= 1;
    const remaining = (perClient.get(client) ?? 1) - 1;
    if (remaining <= 0) perClient.delete(client);
    else perClient.set(client, remaining);
  };

  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== SOCKET_PATH) {
      // Nothing else in this process answers an upgrade today, and leaving the socket open would look to the
      // caller like a server that took the request and then went quiet.
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    const client = clientOf(req);
    const mine = perClient.get(client) ?? 0;
    if (open >= MAX_SOCKETS || mine >= MAX_SOCKETS_PER_CLIENT) {
      options.logger.warn(`REALTIME_PROXY_REJECTED :: ${open} open, ${mine} from ${client}`);
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    open += 1;
    perClient.set(client, mine + 1);

    const upstream = connect({ host: target.host, port: target.port });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      release(client);
      socket.destroy();
      upstream.destroy();
    };

    upstream.setNoDelay(true);
    socket.setNoDelay(true);
    upstream.on('connect', () => {
      const lines = [`${req.method ?? 'GET'} ${req.url ?? SOCKET_PATH} HTTP/1.1`];
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        lines.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', (error: Error) => {
      // Centrifugo down is not an API failure: the message is already committed over HTTP, and the surface
      // reads the thread the way it does today. One line here, and the client's own backoff does the rest.
      options.logger.warn(`REALTIME_PROXY_UPSTREAM_FAILED :: ${error.message}`);
      close();
    });
    socket.on('error', close);
    socket.on('close', close);
    upstream.on('close', close);
  });
}
