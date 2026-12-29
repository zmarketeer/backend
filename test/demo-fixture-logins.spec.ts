import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, type TestCtx } from './helpers.js';

/**
 * The two demo logins the next permission change needs, as the migration that creates them.
 *
 * A permission change has to be checked as a marketing manager and as a finance manager, and an invitation-based
 * account needs a mailbox round trip every time - so the fixture is a migration: repeatable, and applied by the
 * deploy's own migrate step. Its password is copied from the demo owner's row rather than written anywhere,
 * because this repository holds no password and every demo login answers to `SEED_DEMO_PASSWORD`.
 *
 * The migration has already run before this test, on a database with no demo owner - every test database - and
 * inserted nothing. These tests give it an owner and run its own file against it.
 */
const STATEMENTS = readFileSync('drizzle/0136_demo_marketing_and_finance_logins.sql', 'utf8')
  .split('--> statement-breakpoint')
  .map((part) => part.trim())
  .filter((part) => part.length > 0);

let ctx: TestCtx;

async function count(where: string) {
  const result: any = await ctx.db.execute(sql.raw(`select count(*)::int as n from ${where}`));
  return Number((result?.rows ?? result)[0].n);
}

beforeAll(async () => {
  ctx = await createTestApp();
  const [owner] = await ctx.db
    .insert(schema.users)
    .values({ email: 'owner1@zmarketeer.com', passwordHash: 'hash-of-the-demo-password', fullName: 'Demo Owner', role: 'ORG_OWNER' })
    .returning();
  const [org] = await ctx.db.insert(schema.organizations).values({ name: 'Demo Org', ownerUserId: owner.id }).returning();
  const [brand] = await ctx.db.insert(schema.brands).values({ name: 'Demo Brand', industry: 'fashion', organizationId: org.id }).returning();
  await ctx.db.insert(schema.brandMembers).values({ userId: owner.id, brandId: brand.id, role: 'ORG_OWNER' });
  // Warm the connection: the first statement through this driver prepares rather than applies, and a fixture test
  // that wrote nothing would fail for the driver's reason instead of the SQL's.
  for (const statement of STATEMENTS) await ctx.db.execute(sql.raw(statement));
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the demo marketing and finance logins', () => {
  it('creates both, carrying the demo owner\u2019s password', async () => {
    expect(await count(`users where email like 'marketing1@%' and password_hash = 'hash-of-the-demo-password' and role = 'MARKETING_MANAGER'`)).toBe(1);
    expect(await count(`users where email like 'finance1@%' and password_hash = 'hash-of-the-demo-password' and role = 'FINANCE_MANAGER'`)).toBe(1);
  });

  it('gives each a membership on the demo owner\u2019s brand, with the same role', async () => {
    expect(await count(`brand_members m join users u on u.id = m.user_id where u.email like 'marketing1@%' and m.role = 'MARKETING_MANAGER'`)).toBe(1);
    expect(await count(`brand_members m join users u on u.id = m.user_id where u.email like 'finance1@%' and m.role = 'FINANCE_MANAGER'`)).toBe(1);
  });

  it('is idempotent: running the file again adds nothing', async () => {
    for (const statement of STATEMENTS) await ctx.db.execute(sql.raw(statement));
    expect(await count(`users where email like 'marketing1@%'`)).toBe(1);
    expect(await count(`users where email like 'finance1@%'`)).toBe(1);
    expect(await count(`brand_members m join users u on u.id = m.user_id where u.email like 'marketing1@%' or u.email like 'finance1@%'`)).toBe(2);
  });
});
