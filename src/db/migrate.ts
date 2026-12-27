import { writeLine } from '../common/json-logger.js';
import '../env.js';
import { loadDatabaseConfig } from '../config.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { MIGRATION_LOCK_KEY, MIGRATION_LOCK_WAIT_MS } from './migration-lock.js';
import { watchMigrationNotices } from './migration-notice.js';

async function main() {
  const cfg = loadDatabaseConfig();
  const pool = new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX });
  // Every connection the migrator borrows, not only the one held below: a notice arrives on whichever connection
  // ran the statement, and a migration that reports its row count is worth nothing if the line lands nowhere.
  pool.on('connect', (connection) => watchMigrationNotices(connection));
  const client = await pool.connect();
  watchMigrationNotices(client);
  let held = false;
  try {
    const deadline = Date.now() + MIGRATION_LOCK_WAIT_MS;
    for (;;) {
      const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [
        MIGRATION_LOCK_KEY,
      ]);
      if (rows[0]?.ok) {
        held = true;
        break;
      }
      if (Date.now() >= deadline) {
        // Not a retry: a container that cannot get the lock must not start serving, so this exits non-zero and
        // the container restarts loudly rather than waiting forever behind a migration that never finishes.
        throw new Error(
          `migrations: another process held the migration lock for ${MIGRATION_LOCK_WAIT_MS / 1000}s; refusing to start`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
    writeLine('zmarketeer-migrate', 'INFO', 'migrations applied');
  } finally {
    if (held) {
      await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    }
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  writeLine('zmarketeer-migrate', 'ERROR', err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
