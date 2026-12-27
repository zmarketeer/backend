import { writeLine } from '../common/json-logger.js';
import '../env.js';
import { loadDatabaseConfig } from '../config.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema/index.js';
import { seedDemo } from './seed-data.js';

async function main() {
  const cfg = loadDatabaseConfig();
  const pool = new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX });
  // `--force` is the deliberate way past the disposable-database guard: the seed deletes every row in
  // the tables it knows about, so meaning it has to be said out loud.
  const result = await seedDemo(drizzle(pool, { schema }) as never, { force: process.argv.includes('--force') });
  await pool.end();
  writeLine('zmarketeer-seed', 'INFO', 'seed complete', { result });
}

main().catch((err) => {
  writeLine('zmarketeer-seed', 'ERROR', err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
