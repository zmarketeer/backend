import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { seedDemo } from '../src/db/seed-data.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The seed empties every table it knows about before writing demo data.
 *
 * That is right on a disposable box and an outage anywhere else: `resetAll` takes users, campaigns,
 * invitations, branches and platform settings with it. These cases pin the refusal, because the guard
 * only matters on the day someone runs it against the wrong database.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
}, 60000);

afterAll(async () => {
  await ctx.close();
});

describe('seedDemo refuses a database that is not disposable', () => {
  it('refuses when the environment says production', async () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(seedDemo(ctx.db as never, {})).rejects.toThrow(/NODE_ENV is production/);
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });

  it('refuses when an account was made by a person, and deletes nothing on the way out', async () => {
    const [user] = await ctx.db
      .insert(schema.users)
      .values({ email: 'someone@acme.test', passwordHash: 'x', fullName: 'Someone', role: 'PLATFORM_ADMIN' } as never)
      .returning({ id: schema.users.id });
    expect(user.id).toBeTruthy();

    const [{ n: before }] = ((await ctx.db.execute(sql`select count(*)::int as n from influencers`)) as unknown as {
      rows: { n: number }[];
    }).rows;

    await expect(seedDemo(ctx.db as never, {})).rejects.toThrow(/not created by this seed/);

    // Refused before deleting anything: the seeded data and the real account are both still there.
    const [{ n: after }] = ((await ctx.db.execute(sql`select count(*)::int as n from influencers`)) as unknown as {
      rows: { n: number }[];
    }).rows;
    expect(after).toBe(before);
    const [{ n: accounts }] = ((await ctx.db.execute(
      sql`select count(*)::int as n from users where email = 'someone@acme.test'`,
    )) as unknown as { rows: { n: number }[] }).rows;
    expect(accounts).toBe(1);
  });

  it('refuses when the platform has a transfer account configured', async () => {
    await ctx.db.execute(sql`delete from users where email = 'someone@acme.test'`);
    await ctx.db.execute(sql`
      update platform_settings
      set value = jsonb_set(value, '{bank,iban}', '"EG000000000000000000000000000"'::jsonb)
      where key = 'billing'
    `);
    await expect(seedDemo(ctx.db as never, {})).rejects.toThrow(/transfer account configured/);
  });
});
