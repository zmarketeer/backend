import { bootPhase } from './boot-trace.js';
import './env.js';
import { Logger } from '@nestjs/common';
import 'reflect-metadata';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';
import { enableGracefulShutdown } from './shutdown.js';
import { attachSocketProxy } from './modules/chat/realtime-socket.js';
import * as schema from './db/schema/index.js';

async function main() {
  bootPhase('main-entry');
  const cfg = loadConfig();
  bootPhase('config-loaded');
  const db = drizzle(new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX }), { schema });
  const app = await createApp(db as any);
  bootPhase('app-created');
  enableGracefulShutdown(app);
  // The websocket upgrade is not a route: it arrives before routing, so it is attached to the server rather
  // than declared as a controller. Without this the socket has nowhere to be opened from.
  attachSocketProxy(app.getHttpServer(), { apiUrl: cfg.CENTRIFUGO_API_URL, logger: new Logger('realtime-proxy') });
  await app.listen(cfg.PORT, '0.0.0.0');
  bootPhase('listening');
}

main().catch((err) => {
  // The app's own logger when there is one; a line from a process that failed before Nest existed still has to
  // carry the service name, so the fallback writes the same JSON shape rather than a bare stack on stdout.
  new Logger('api').error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
