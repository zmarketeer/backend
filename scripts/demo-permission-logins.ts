/**
 * Creates the two demo logins a permission change needs to be checked against: marketing1@zmarketeer.com with
 * MARKETING_MANAGER and finance1@zmarketeer.com with FINANCE_MANAGER, each a member of the demo owner's brand.
 *
 * It is a fixture, and it is not in the deploy path. The first draft of this was a migration guarded by data
 * presence - "a database without the demo owner inserts nothing" - which reads safe and is not: production has the
 * demo owner, so that migration would have created two live accounts with the seed password on the next deploy.
 * The guard is the environment, checked here before a single statement runs:
 *
 *   - NODE_ENV=production is refused outright. There is no flag that overrides it.
 *   - DEMO_FIXTURE_LOGINS=yes is required, so an unattended run does nothing.
 *   - it is a dry run unless --apply is passed, and it prints the database host it would write to.
 *
 *   NODE_ENV=staging DEMO_FIXTURE_LOGINS=yes pnpm tsx scripts/demo-permission-logins.ts           # what it would do
 *   NODE_ENV=staging DEMO_FIXTURE_LOGINS=yes pnpm tsx scripts/demo-permission-logins.ts --apply   # write it
 *
 * The statements live in `scripts/demo-permission-logins.sql` so the test runs the same text this runs.
 */
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import '../src/env.js';
import { loadDatabaseConfig } from '../src/config.js';

const STATEMENTS = readFileSync(new URL('./demo-permission-logins.sql', import.meta.url), 'utf8')
  .split('--> statement-breakpoint')
  .map((part) => part.trim())
  .filter((part) => part.length > 0);

/**
 * Why this run must not write, or null when it may.
 *
 * Exported because it is the guard the reviewer could not read: a test asserts each refusal, so removing one of
 * them fails the suite instead of shipping.
 */
export function refusalFor(env: NodeJS.ProcessEnv): string | null {
  if (env.NODE_ENV === 'production') {
    return 'refusing: NODE_ENV=production. Demo logins are not created on production by this script or by any deploy.';
  }
  if (env.DEMO_FIXTURE_LOGINS !== 'yes') {
    return 'refusing: set DEMO_FIXTURE_LOGINS=yes to confirm this database is one where demo logins belong.';
  }
  return null;
}

/** The host the connection string points at, without credentials, so an operator sees where a write would land. */
export function hostOf(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return '(unreadable DATABASE_URL)';
  }
}

async function main() {
  const refusal = refusalFor(process.env);
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }

  const apply = process.argv.includes('--apply');
  const { DATABASE_URL } = loadDatabaseConfig();
  console.log(`demo logins: target ${hostOf(DATABASE_URL)}${apply ? '' : ' (dry run, pass --apply to write)'}`);

  const pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    if (!apply) {
      const { rows } = await client.query<{ email: string }>(
        `select email from users where lower(email) in ('owner1@zmarketeer.com','marketing1@zmarketeer.com','finance1@zmarketeer.com') order by email`,
      );
      const present = new Set(rows.map((row) => row.email.toLowerCase()));
      console.log(`  demo owner present: ${present.has('owner1@zmarketeer.com') ? 'yes' : 'no - nothing would be inserted'}`);
      for (const email of ['marketing1@zmarketeer.com', 'finance1@zmarketeer.com']) {
        console.log(`  ${email}: ${present.has(email) ? 'already exists' : 'would be created'}`);
      }
      return;
    }

    await client.query('begin');
    for (const statement of STATEMENTS) await client.query(statement);
    const { rows } = await client.query<{ email: string; role: string }>(
      `select u.email, u.role from users u
        where lower(u.email) in ('marketing1@zmarketeer.com','finance1@zmarketeer.com')
        order by u.email`,
    );
    await client.query('commit');
    if (rows.length === 0) {
      console.log('  created nothing: this database has no demo owner (owner1@zmarketeer.com), which is what the fixture keys on.');
    }
    for (const row of rows) console.log(`  ${row.email}: ${row.role}`);
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

const invokedDirectly = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '');
if (invokedDirectly) {
  await main();
}
