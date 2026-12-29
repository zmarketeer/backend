/**
 * A known login for every influencer in the demo data.
 *
 * The seed gives the first eight influencers an account (`influencer1..8@example.com`) and leaves the rest with
 * `user_id = null`, so a tester can represent eight of twenty-four. The card that asks for this names the cost: a
 * demo campaign can invite somebody nobody can sign in as, and the only way to test her side is to ask the product
 * owner for data.
 *
 * This is a fixture, not a migration and not a seed run, and it is outside the deploy path. The gate is the
 * environment (`scripts/demo-fixture-gate.ts`): production is refused outright, `DEMO_FIXTURE_LOGINS=yes` is
 * required, and it is a dry run unless `--apply`.
 *
 * The password is copied from an existing demo login rather than hashed here: the repository holds no password, and
 * every demo login answers to `SEED_DEMO_PASSWORD` because the seed created the first of them from it. Copying the
 * hash keeps one password across every demo account instead of a second one nobody wrote down.
 *
 *   NODE_ENV=staging DEMO_FIXTURE_LOGINS=yes pnpm tsx scripts/demo-influencer-logins.ts           # what it would do
 *   NODE_ENV=staging DEMO_FIXTURE_LOGINS=yes pnpm tsx scripts/demo-influencer-logins.ts --apply   # write it
 */
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import '../src/env.js';
import { loadDatabaseConfig } from '../src/config.js';
import { hostOf, refusalFor } from './demo-fixture-gate.js';

/** One influencer that needs an account, and the address it will get. */
export interface PlannedLogin {
  influencerId: string;
  displayName: string;
  email: string;
}

/**
 * The addresses to create, from the influencers that have no account and the highest number already in use.
 *
 * Numbering continues the seed's own convention (`influencer<N>@example.com`) instead of inventing a second one, and
 * the order is the order the influencers were created in, so a re-run plans the same addresses for the same people.
 * Exported so a test can prove the plan without a database.
 */
export function planLogins(
  influencers: { id: string; displayName: string; userId: string | null }[],
  highestExisting: number,
): PlannedLogin[] {
  return influencers
    .filter((influencer) => influencer.userId === null)
    .map((influencer, index) => ({
      influencerId: influencer.id,
      displayName: influencer.displayName,
      email: `influencer${highestExisting + index + 1}@example.com`,
    }));
}

/** The highest `influencer<N>@example.com` number already in use, so a new address cannot collide with one. */
export function highestNumber(emails: string[]): number {
  let highest = 0;
  for (const email of emails) {
    const match = /^influencer(\d+)@example\.com$/i.exec(email.trim());
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

/**
 * The one statement the fixture runs, per influencer: create the account and point the profile at it.
 *
 * Returned as a drizzle statement rather than written inline so the test runs the same text this runs - the script
 * sends it through `pg`, the test through the test database, and neither can drift from the other.
 */
export function loginStatement(login: PlannedLogin, passwordHash: string) {
  return sql`
    with created as (
      insert into users (email, password_hash, full_name, role)
      values (${login.email}, ${passwordHash}, ${login.displayName}, 'INFLUENCER'::"user_role")
      on conflict (lower(email)) do nothing
      returning id
    )
    update influencers set user_id = coalesce(
      (select id from created),
      (select id from users where lower(email) = lower(${login.email}))
    ) where id = ${login.influencerId} and user_id is null
  `;
}

async function main() {
  const refusal = refusalFor(process.env);
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }

  const apply = process.argv.includes('--apply');
  const { DATABASE_URL } = loadDatabaseConfig();
  console.log(`demo influencer logins: target ${hostOf(DATABASE_URL)}${apply ? '' : ' (dry run, pass --apply to write)'}`);

  const pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    const influencers = (
      await client.query<{ id: string; display_name: string; user_id: string | null }>(
        `select id, display_name, user_id from influencers order by created_at, id`,
      )
    ).rows.map((row) => ({ id: row.id, displayName: row.display_name, userId: row.user_id }));
    const emails = (await client.query<{ email: string }>(`select email from users where email ilike 'influencer%@example.com'`)).rows.map((row) => row.email);

    const plan = planLogins(influencers, highestNumber(emails));
    const withAccount = influencers.length - plan.length;
    console.log(`  ${influencers.length} influencers: ${withAccount} already have an account, ${plan.length} would get one`);
    for (const login of plan) console.log(`    ${login.displayName} -> ${login.email}`);
    if (!apply) return;

    // The hash comes from a demo login that already exists. Without one there is no password to copy, and inventing
    // one here would be a password this repository writes down - so the run stops instead.
    const source = await client.query<{ password_hash: string }>(
      `select password_hash from users
        where email ilike 'influencer%@example.com' or lower(email) = 'owner1@zmarketeer.com'
        order by (email ilike 'influencer%@example.com') desc, email
        limit 1`,
    );
    const hash = source.rows[0]?.password_hash;
    if (!hash) {
      console.error('  nothing written: no demo login exists to copy a password hash from. Seed the demo data first.');
      process.exitCode = 1;
      return;
    }

    // The same statement object the test runs, through the same driver shape: one text, two callers.
    const db = drizzle(client);
    await db.transaction(async (tx) => {
      for (const login of plan) await tx.execute(loginStatement(login, hash));
    });

    const done = await client.query<{ total: number; with_account: number }>(
      `select count(*)::int as total, count(user_id)::int as with_account from influencers`,
    );
    console.log(`  written: ${done.rows[0]?.with_account ?? 0} of ${done.rows[0]?.total ?? 0} influencers now have an account`);
  } finally {
    client.release();
    await pool.end();
  }
}

const invokedDirectly = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '');
if (invokedDirectly) {
  await main();
}
