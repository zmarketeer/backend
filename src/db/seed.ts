import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema/index.js';
import { seedCountries } from './seed-data.js';

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await seedCountries(drizzle(pool, { schema }));
  await pool.end();
  console.log('seed complete');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
