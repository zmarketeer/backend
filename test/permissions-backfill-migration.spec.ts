import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import { DEMO_PERMISSIONS } from '../src/db/seed-data.js';

/**
 * The demo accounts gain the grants their roles imply, once, and nothing else is touched.
 *
 * The seed writes grants at creation and the deploy never seeds, so without this backfill the first deploy that also
 * makes the portal fail closed would show every existing demo account the account screen and nothing else.
 *
 * The fixture that matters most is the second one: an account **outside** the seed set holding an empty array is left
 * exactly as it is. `PUT /v1/admin/users/:id/permissions` accepts an empty list, so a revoked account looks identical
 * to a never-granted one, and a backfill keyed on role would hand the revoked account its full set back in the same
 * deploy that starts enforcing grants - silently undoing a revocation.
 */
const MIGRATION = readFileSync('drizzle/0141_role_permissions_backfill.sql', 'utf8');

/**
 * The three lists this backfill writes, taken from the seed rather than restated here, and sorted because the
 * assertions compare sorted arrays. The last test in this file reads them back out of the SQL and fails if the
 * migration and the seed ever disagree, so the policy has one home.
 */
const sorted = (role: keyof typeof DEMO_PERMISSIONS) => [...DEMO_PERMISSIONS[role]!].sort();
const NINE = sorted('ORG_OWNER');
const FOUR = sorted('BRANCH_STAFF');
const CONSOLE = sorted('PLATFORM_ADMIN');

describe('the role grants backfill', () => {
  it('fills empty arrays by role, leaves hand-set grants alone, and is idempotent', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema }) as any;
    await migrate(db, { migrationsFolder: './drizzle' });

    // Back to the state production is in: the demo accounts exist and hold nothing.
    await client.exec(`update users set permissions = '{}'::text[]`);
    const insert = (id: string, email: string, role: string, permissions: string[]) =>
      client.exec(`
        insert into users (id, email, password_hash, full_name, role, permissions)
        values ('${id}', '${email}', 'x', 'Person', '${role}'::user_role, ARRAY[${permissions.map((p) => `'${p}'`).join(',')}]::text[]);
      `);
    // The seed's own accounts, empty.
    await insert('11111111-1111-4111-8111-111111111111', 'owner1@zmarketeer.com', 'ORG_OWNER', []);
    await insert('22222222-2222-4222-8222-222222222222', 'staff1@zmarketeer.com', 'BRANCH_STAFF', []);
    await insert('55555555-5555-4555-8555-555555555555', 'admin@zmarketeer.com', 'PLATFORM_ADMIN', []);
    // The fixture that proves the guard: an account outside the seed set, revoked to nothing. A role-keyed backfill
    // would hand this one its nine codes back and silently undo the revocation.
    await insert('88888888-8888-4888-8888-888888888888', 'revoked@example.test', 'ORG_OWNER', []);
    // A row somebody granted by hand.
    await insert('66666666-6666-4666-8666-666666666666', 'granted@example.test', 'ORG_OWNER', ['billing.view']);

    await client.exec(MIGRATION);

    const rows = async () =>
      (await client.query<{ email: string; permissions: string[] }>(`select email, permissions from users order by email`)).rows;
    const byEmail = new Map((await rows()).map((row) => [row.email, [...row.permissions].sort()]));

    expect(byEmail.get('owner1@zmarketeer.com')).toEqual(NINE);
    expect(byEmail.get('staff1@zmarketeer.com')).toEqual(FOUR);
    expect(byEmail.get('admin@zmarketeer.com')).toEqual(CONSOLE);
    // The guard: outside the seed set, nothing is written - a revoked account stays revoked.
    expect(byEmail.get('revoked@example.test')).toEqual([]);
    // Hand-set grants survive untouched.
    expect(byEmail.get('granted@example.test')).toEqual(['billing.view']);

    // Twice changes nothing: the first run left no empty array behind for the roles it covers.
    const before = await rows();
    await client.exec(MIGRATION);
    expect(await rows()).toEqual(before);

    // And no brand role ever ends up holding a conversation code.
    for (const email of ['owner1@zmarketeer.com', 'staff1@zmarketeer.com']) {
      expect(byEmail.get(email), email).not.toContain('conversations.read');
      expect(byEmail.get(email), email).not.toContain('conversations.write');
    }

    await client.close();
  }, 180_000);
});

/** The arrays this backfill writes, in file order, read back out of the SQL rather than restated here. */
function grantsIn(sql: string): string[][] {
  return [...sql.matchAll(/ARRAY\[([^\]]*)\]/g)].map((match) => [...match[1]!.matchAll(/'([^']+)'/g)].map((q) => q[1]!));
}

describe('0141 writes the seed lists for the accounts it names', () => {
  const [owners, staff, consoleAccount] = grantsIn(MIGRATION);

  it('writes three lists, so the parse below is reading the whole file', () => {
    expect(grantsIn(MIGRATION)).toHaveLength(3);
  });

  it('matches the seed for the owner, branch-staff and console accounts', () => {
    const written: Array<[keyof typeof DEMO_PERMISSIONS, string[] | undefined]> = [
      ['ORG_OWNER', owners],
      ['BRANCH_STAFF', staff],
      ['PLATFORM_ADMIN', consoleAccount],
    ];
    for (const [role, granted] of written) {
      expect([...granted!].sort(), `${role}: 0141 and DEMO_PERMISSIONS disagree`).toEqual(sorted(role));
    }
  });
});
