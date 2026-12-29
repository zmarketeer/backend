import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { refusalFor } from '../scripts/demo-fixture-gate.js';
import { highestNumber, loginStatement, planLogins } from '../scripts/demo-influencer-logins.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * A known login for every influencer in the demo data.
 *
 * The seed gives the first eight influencers an account and leaves the rest with no user, so a tester can represent
 * eight of twenty-four and a demo campaign can invite somebody nobody can sign in as. The fixture is a script with an
 * environment gate, not a migration and not a seed run - the same shape as the permission logins, and for the same
 * reason: a fixture in the deploy path creates accounts on the live database.
 *
 * The tests below hold the two halves: the plan (which addresses, for whom, continuing the seed's numbering) and the
 * statement, run against the seeded test database until every influencer can sign in.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = (await createSeededTestApp()).ctx;
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

describe('the plan', () => {
  it('leaves an influencer who already has an account alone, and numbers the rest on from the seed', () => {
    const plan = planLogins(
      [
        { id: 'a', displayName: 'Has account', userId: 'user-1' },
        { id: 'b', displayName: 'مريم إبراهيم', userId: null },
        { id: 'c', displayName: 'Nobody', userId: null },
      ],
      8,
    );
    expect(plan).toEqual([
      { influencerId: 'b', displayName: 'مريم إبراهيم', email: 'influencer9@example.com' },
      { influencerId: 'c', displayName: 'Nobody', email: 'influencer10@example.com' },
    ]);
  });

  it('reads the highest number in use, and ignores anything that is not the seed’s own convention', () => {
    expect(highestNumber(['influencer1@example.com', 'influencer12@example.com', 'owner1@zmarketeer.com', 'staff1@example.com'])).toBe(12);
    expect(highestNumber([])).toBe(0);
    expect(highestNumber(['influencerx@example.com'])).toBe(0);
  });

  it('refuses production and needs an explicit opt-in, like every demo fixture', () => {
    expect(refusalFor({ NODE_ENV: 'production', DEMO_FIXTURE_LOGINS: 'yes' })).toContain('NODE_ENV=production');
    expect(refusalFor({ NODE_ENV: 'staging' })).toContain('DEMO_FIXTURE_LOGINS=yes');
    expect(refusalFor({ NODE_ENV: 'staging', DEMO_FIXTURE_LOGINS: 'yes' })).toBeNull();
  });
});

describe('the statement', () => {
  it('gives every influencer in the demo data an account that shares the demo password', async () => {
    const before = await ctx.db
      .select({ id: schema.influencers.id, displayName: schema.influencers.displayName, userId: schema.influencers.userId })
      .from(schema.influencers);
    const emails = (await ctx.db.select({ email: schema.users.email }).from(schema.users)).map((row) => row.email);
    const plan = planLogins(before, highestNumber(emails));
    expect(plan.length, 'the seeded data leaves some influencers without an account').toBeGreaterThan(0);

    const [owner] = await ctx.db.select({ hash: schema.users.passwordHash }).from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    for (const login of plan) await ctx.db.execute(loginStatement(login, owner.hash));
    // A second pass writes nothing: the statement is idempotent, so a run that stopped halfway can be repeated.
    for (const login of plan) await ctx.db.execute(loginStatement(login, owner.hash));

    const after = await ctx.db.select({ userId: schema.influencers.userId }).from(schema.influencers);
    expect(after.filter((row) => row.userId === null), 'an influencer with no account').toEqual([]);

    const created = await ctx.db.select({ email: schema.users.email, hash: schema.users.passwordHash }).from(schema.users).where(eq(schema.users.role, 'INFLUENCER'));
    const ours = created.filter((row) => plan.some((login) => login.email === row.email));
    expect(ours.length, 'one account per planned login').toBe(plan.length);
    expect(new Set(ours.map((row) => row.hash)).size, 'every new account carries the demo hash').toBe(1);
    expect(ours[0]?.hash).toBe(owner.hash);
  });

  it('adds nothing on a second run: the plan is empty once everyone has an account', async () => {
    const rows = await ctx.db
      .select({ id: schema.influencers.id, displayName: schema.influencers.displayName, userId: schema.influencers.userId })
      .from(schema.influencers);
    const emails = (await ctx.db.select({ email: schema.users.email }).from(schema.users)).map((row) => row.email);
    expect(planLogins(rows, highestNumber(emails))).toEqual([]);
  });
});
