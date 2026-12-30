import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import { DEMO_PERMISSIONS } from '../src/db/seed-data.js';

/**
 * Every real brand-side account gets its role's codes once, and nobody who already holds any is touched.
 *
 * The 0141 backfill keyed on the seed accounts' email addresses. Measured against a restored production copy, that
 * set matches **zero rows there** - there is no @zmarketeer.com account in production - so the four ORG_OWNER
 * accounts holding no codes would have met the portal's fail-closed rail with one screen out of ten.
 *
 * This one keys on role, which is only safe because 0142 added `permissions_set_at`: an empty array with a null
 * stamp is "nobody ever decided", and an empty array with a stamp is "somebody revoked everything". Only the first
 * is filled. The assertions below pin the exact set for each role, because a migration that grants by role to live
 * accounts is the one change that could over-grant silently.
 */
const MIGRATION = readFileSync('drizzle/0143_role_default_grants.sql', 'utf8');

/**
 * The expectations below are the seed's own lists, not a second copy of them.
 *
 * The policy lives in one place, `DEMO_PERMISSIONS` in `src/db/seed-data.ts`: `seed-permissions.spec.ts` pins the
 * seed against `ALL_PERMISSIONS` and `BRANCH_STAFF_PERMISSIONS`, and the last test in this file pins the arrays this
 * migration writes against the seed. So a divergence fails the build with the role named, instead of surfacing in
 * production as a campaign page with no pay button and nothing saying why.
 */
const sorted = (role: keyof typeof DEMO_PERMISSIONS) => [...DEMO_PERMISSIONS[role]!].sort();
const OWNER = sorted('ORG_OWNER');
const MARKETING = sorted('MARKETING_MANAGER');
const FINANCE = sorted('FINANCE_MANAGER');
const BRANCH = sorted('BRANCH_STAFF');

describe('the role default grants migration', () => {
  it('grants each role exactly its set, skips a recorded revocation, and is idempotent', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema }) as any;
    await migrate(db, { migrationsFolder: './drizzle' });
    await client.exec(`update users set permissions = '{}'::text[], permissions_set_at = null`);

    const insert = (id: string, email: string, role: string, permissions: string[], decided: boolean) =>
      client.exec(`
        insert into users (id, email, password_hash, full_name, role, permissions, permissions_set_at)
        values ('${id}', '${email}', 'x', 'Person', '${role}'::user_role,
                ARRAY[${permissions.map((p) => `'${p}'`).join(',')}]::text[],
                ${decided ? 'now()' : 'null'});
      `);
    // Never granted: the four owners production actually has.
    await insert('11111111-1111-4111-8111-111111111111', 'owner-a@oktomart.com', 'ORG_OWNER', [], false);
    await insert('22222222-2222-4222-8222-222222222222', 'manager-a@oktomart.com', 'BRAND_MANAGER', [], false);
    await insert('33333333-3333-4333-8333-333333333333', 'marketing-a@oktomart.com', 'MARKETING_MANAGER', [], false);
    await insert('44444444-4444-4444-8444-444444444444', 'finance-a@oktomart.com', 'FINANCE_MANAGER', [], false);
    // Branch staff as 0134 left them: already holding the four, so the migration must not touch the row.
    await insert('55555555-5555-4555-8555-555555555555', 'staff-a@oktomart.com', 'BRANCH_STAFF', BRANCH, false);
    // The case the stamp exists for: revoked to nothing on purpose, by an admin, after #713.
    await insert('66666666-6666-4666-8666-666666666666', 'revoked@oktomart.com', 'ORG_OWNER', [], true);
    // A hand-made grant of one code, never decided: non-empty, so untouched.
    await insert('77777777-7777-4777-8777-777777777777', 'custom@oktomart.com', 'ORG_OWNER', ['billing.view'], false);
    // Roles that get no default at all.
    await insert('88888888-8888-4888-8888-888888888888', 'admin@oktomart.com', 'PLATFORM_ADMIN', [], false);
    await insert('99999999-9999-4999-8999-999999999999', 'influencer@example.test', 'INFLUENCER', [], false);

    await client.exec(MIGRATION);

    const perms = async (email: string) => {
      const rows = await client.query<{ permissions: string[] }>(`select permissions from users where email = $1`, [email]);
      return [...rows.rows[0]!.permissions].sort();
    };
    expect(await perms('owner-a@oktomart.com')).toEqual(OWNER);
    expect(await perms('manager-a@oktomart.com')).toEqual(OWNER);
    expect(await perms('marketing-a@oktomart.com')).toEqual(MARKETING);
    expect(await perms('finance-a@oktomart.com')).toEqual(FINANCE);
    expect(await perms('staff-a@oktomart.com')).toEqual(BRANCH);
    // The two that must not move: a recorded revocation, and a hand-made grant.
    expect(await perms('revoked@oktomart.com')).toEqual([]);
    expect(await perms('custom@oktomart.com')).toEqual(['billing.view']);
    // And the roles this migration does not map.
    expect(await perms('admin@oktomart.com')).toEqual([]);
    expect(await perms('influencer@example.test')).toEqual([]);

    // Idempotent: a second run changes nothing, including the stamp on rows it already filled.
    await client.exec(MIGRATION);
    expect(await perms('owner-a@oktomart.com')).toEqual(OWNER);
    expect(await perms('revoked@oktomart.com')).toEqual([]);
  });

  it('is a no-op on a database with no brand-side accounts', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema }) as any;
    await migrate(db, { migrationsFolder: './drizzle' });
    await client.exec(`delete from users`);
    await client.exec(MIGRATION);
    const rows = await client.query<{ n: number }>(`select count(*)::int as n from users where cardinality(permissions) > 0`);
    expect(rows.rows[0]!.n).toBe(0);
  });
});

/** The arrays this migration writes, in file order, read back out of the SQL rather than restated here. */
function grantsIn(sql: string): string[][] {
  return [...sql.matchAll(/ARRAY\[([^\]]*)\]/g)].map((match) => [...match[1]!.matchAll(/'([^']+)'/g)].map((q) => q[1]!));
}

describe('0143 grants what the seed grants, role for role', () => {
  const [owners, marketing, finance, branch] = grantsIn(MIGRATION);

  it('writes four lists, so the parse below is reading the whole file', () => {
    expect(grantsIn(MIGRATION)).toHaveLength(4);
  });

  it('writes exactly the seed list for each role it maps', () => {
    const written: Array<[keyof typeof DEMO_PERMISSIONS, string[] | undefined]> = [
      ['ORG_OWNER', owners],
      ['BRAND_MANAGER', owners],
      ['MARKETING_MANAGER', marketing],
      ['FINANCE_MANAGER', finance],
      ['BRANCH_STAFF', branch],
    ];
    for (const [role, granted] of written) {
      expect([...granted!].sort(), `${role}: 0143 and DEMO_PERMISSIONS disagree`).toEqual(sorted(role));
    }
  });
});
