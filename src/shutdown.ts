import type { INestApplication } from '@nestjs/common';
import { serviceName, writeLine } from './common/json-logger.js';
import type { Server } from 'node:http';

/**
 * Docker stops a container by sending SIGTERM and waiting, then SIGKILL when the timeout runs out.
 * Without a handler the process dies on the signal, so every request being served at that moment is
 * cut off: the client sees a reset, not a response. That is the normal case during a deploy.
 *
 * Two pieces. Nest has to close the app on the signal, which stops the listener and lets the requests
 * already in hand finish. And the server has to drop the connections that are only idle: the proxy in
 * front keeps a pool of keep-alive sockets open, close() waits for those too, and waiting on them
 * spends the whole stop timeout and gets the process killed before the real requests finish.
 */
export function enableGracefulShutdown(
  app: INestApplication,
  log: (line: string) => void = (line) => writeLine(serviceName('zmarketeer-api'), 'INFO', line),
) {
  app.enableShutdownHooks();
  const server = app.getHttpServer() as Server & { closeIdleConnections?: () => void };
  const dropIdle = () => server.closeIdleConnections?.();
  const onSignal = (signal: string) => {
    log(`${signal} received: finishing requests in flight, then exiting`);
    dropIdle();
  };
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.once('SIGINT', () => onSignal('SIGINT'));
}
