import '../env.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema/index.js';
import { seedDemo } from './seed-data.js';

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const result = await seedDemo(drizzle(pool, { schema }) as never);
  await pool.end();
  console.log('seed complete', JSON.stringify(result));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
