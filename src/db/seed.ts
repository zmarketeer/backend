import '../env.js';
import { loadDatabaseConfig } from '../config.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema/index.js';
import { seedDemo } from './seed-data.js';

async function main() {
  const cfg = loadDatabaseConfig();
  const pool = new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX });
  const result = await seedDemo(drizzle(pool, { schema }) as never);
  await pool.end();
  console.log('seed complete', JSON.stringify(result));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
