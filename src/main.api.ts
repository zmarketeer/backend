import './env.js';
import 'reflect-metadata';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';
import { enableGracefulShutdown } from './shutdown.js';
import * as schema from './db/schema/index.js';

async function main() {
  const cfg = loadConfig();
  const db = drizzle(new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX }), { schema });
  const app = await createApp(db as any);
  enableGracefulShutdown(app);
  await app.listen(cfg.PORT, '0.0.0.0');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
