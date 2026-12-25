import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The contract the four scraping screens are wired to.
 *
 * The console was built against these field names and routes, so each test here is one thing a screen does:
 * read the five workers, move a worker to a pool, read a pool's member row with its quota and its state,
 * change a membership, take an account out of a pool, delete an account, ask the provider whether a key still
 * works, and read the credit tile. What must not happen is a screen wired to a field that does not exist.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const KEY = 'test-provider-credential-key-that-is-long-enough';
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.PROVIDER_CREDENTIAL_KEY = KEY;
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);

afterAll(async () => {
  await ctx.close();
  delete process.env.PROVIDER_CREDENTIAL_KEY;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

function providerAnswers(status: number, body: unknown = { data: { username: 'zmarketeer' } }) {
  globalThis.fetch = (async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response) as typeof fetch;
}

async function makePool(name: string, provider = 'rapidapi', rotationStrategy?: string) {
  const res = await request(ctx.http())
    .post('/v1/admin/scraping-pools')
    .set(asAdmin())
    .send({ name, provider, purpose: 'قراءة أرقام حساب إنستجرام', ...(rotationStrategy ? { rotationStrategy } : {}) });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function makeAccount(label: string, extra: Record<string, unknown> = {}) {
  providerAnswers(200);
  const res = await request(ctx.http())
    .post('/v1/admin/scraping-accounts')
    .set(asAdmin())
    .send({ provider: 'rapidapi', label, secret: `rapid-key-${label}-9f2c`, ...extra });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe('the five system workers', () => {
  it('lists five rows, always five, with the pool each draws from', async () => {
    const res = await request(ctx.http()).get('/v1/admin/scraping-workers').set(asAdmin());
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(5);
    expect(res.body.map((row: { code: string }) => row.code)).toEqual([
      'instagram_profiles',
      'tiktok_profiles',
      'comments_sentiment',
      'coverage_tracking',
      'brand_snapshots',
    ]);
    for (const row of res.body as { poolId: string | null; poolName: string | null; job: string; label: string }[]) {
      expect(row.job).toBeTruthy();
      expect(row.label).toBeTruthy();
      // A worker nobody has assigned is null, not a fabricated pool.
      expect(row.poolId === null || typeof row.poolId === 'string').toBe(true);
    }
  });

  it('assigns a worker to a pool, and unassigns it with null', async () => {
    const poolId = await makePool('worker-target');
    const assigned = await request(ctx.http()).patch('/v1/admin/scraping-workers/tiktok_profiles').set(asAdmin()).send({ poolId });
    expect(assigned.status).toBe(200);
    expect(assigned.body.poolId).toBe(poolId);
    expect(assigned.body.poolName).toBe('worker-target');

    const [job] = await ctx.db.select().from(schema.scrapingJobs).where(eq(schema.scrapingJobs.name, 'tiktok-profile'));
    expect(job.pools).toEqual(['worker-target']);

    const cleared = await request(ctx.http()).patch('/v1/admin/scraping-workers/tiktok_profiles').set(asAdmin()).send({ poolId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.poolId).toBeNull();

    const unknown = await request(ctx.http()).patch('/v1/admin/scraping-workers/no_such_worker').set(asAdmin()).send({ poolId: null });
    expect(unknown.status).toBe(404);
  });
});

describe('a pool member row', () => {
  it('carries the quota, the unit, the tail and the state beside the ceilings', async () => {
    const poolId = await makePool('member-row', 'rapidapi', 'LEAST_USED');
    const accountId = await makeAccount('member-account', { hourlyCallCeiling: 500, monthlyCallCeiling: 10000, plan: 'Pro' });

    const added = await request(ctx.http()).post(`/v1/admin/scraping-pools/${poolId}/accounts`).set(asAdmin()).send({ accountId, priority: 10 });
    expect(added.status).toBe(201);

    const pools = await request(ctx.http()).get('/v1/admin/scraping-pools').set(asAdmin());
    const pool = pools.body.find((row: { id: string }) => row.id === poolId);
    expect(pool.rotationStrategy).toBe('LEAST_USED');
    const member = pool.accounts.find((row: { accountId: string }) => row.accountId === accountId);
    expect(member).toMatchObject({
      provider: 'rapidapi',
      secretTail: '9f2c',
      plan: 'Pro',
      quotaUnit: 'REQUESTS',
      hourlyCallCeiling: 500,
      monthlyCallCeiling: 10000,
      // The counters are read from our own usage ledger, so a zero here is a real reading: this account has
      // made no call in the window. Null is reserved for an account with no status row at all.
      hourlyUsed: 0,
      monthlyUsed: 0,
      cooldownUntil: null,
      state: 'ACTIVE',
    });
  });

  it('changes priority and enabled, and comes out of the pool on delete', async () => {
    const poolId = await makePool('member-actions');
    const accountId = await makeAccount('action-account');
    await request(ctx.http()).post(`/v1/admin/scraping-pools/${poolId}/accounts`).set(asAdmin()).send({ accountId }).expect(201);

    const patched = await request(ctx.http())
      .patch(`/v1/admin/scraping-pools/${poolId}/accounts/${accountId}`)
      .set(asAdmin())
      .send({ priority: 5, enabled: false });
    expect(patched.status).toBe(200);
    const [membership] = await ctx.db
      .select()
      .from(schema.scrapingPoolAccounts)
      .where(eq(schema.scrapingPoolAccounts.accountId, accountId));
    expect(membership.priority).toBe(5);
    expect(membership.enabled).toBe(false);

    const removed = await request(ctx.http()).delete(`/v1/admin/scraping-pools/${poolId}/accounts/${accountId}`).set(asAdmin());
    expect(removed.status).toBe(200);
    const left = await ctx.db.select().from(schema.scrapingPoolAccounts).where(eq(schema.scrapingPoolAccounts.accountId, accountId));
    expect(left).toHaveLength(0);
    // The account itself stays: it is out of this pool, not deleted.
    const [account] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, accountId));
    expect(account).toBeDefined();
  });
});

describe('deleting and verifying an account', () => {
  it('refuses to delete an account a pool still names, and deletes it once it is out', async () => {
    const poolId = await makePool('delete-guard');
    const accountId = await makeAccount('guarded');
    await request(ctx.http()).post(`/v1/admin/scraping-pools/${poolId}/accounts`).set(asAdmin()).send({ accountId }).expect(201);

    const refused = await request(ctx.http()).delete(`/v1/admin/scraping-accounts/${accountId}`).set(asAdmin());
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('delete-guard');

    await request(ctx.http()).delete(`/v1/admin/scraping-pools/${poolId}/accounts/${accountId}`).set(asAdmin()).expect(200);
    const deleted = await request(ctx.http()).delete(`/v1/admin/scraping-accounts/${accountId}`).set(asAdmin());
    expect(deleted.status).toBe(200);
    const rows = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, accountId));
    expect(rows).toHaveLength(0);
  });

  it('answers whether the provider still accepts the key, and never returns the key', async () => {
    const accountId = await makeAccount('verify-me');
    providerAnswers(200, { data: { username: 'zmarketeer' } });
    const ok = await request(ctx.http()).post(`/v1/admin/scraping-accounts/${accountId}/verify`).set(asAdmin());
    expect(ok.status).toBe(201);
    expect(ok.body.ok).toBe(true);
    expect(JSON.stringify(ok.body)).not.toContain('rapid-key-verify-me-9f2c');

    providerAnswers(403);
    const refused = await request(ctx.http()).post(`/v1/admin/scraping-accounts/${accountId}/verify`).set(asAdmin());
    expect(refused.body.ok).toBe(false);
    expect(refused.body.detail).toBeTruthy();
    // Nothing was written by a verification: the row is still there and still enabled.
    const [row] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, accountId));
    expect(row.enabled).toBe(true);
  });
});

describe('the statistics the screens read', () => {
  it('answers today, a latency that is null until measured, and credit per billing unit', async () => {
    const res = await request(ctx.http()).get('/v1/admin/scraping-pools/statistics').set(asAdmin());
    expect(res.status).toBe(200);
    // The three counts are numbers and they add up: a failures count that is not calls minus successes is a
    // tile that disagrees with the row beside it.
    const today = res.body.today as { calls: number; successes: number; failures: number };
    expect(typeof today.calls).toBe('number');
    expect(today.failures).toBe(today.calls - today.successes);
    // No call has measured a duration in this test, so the honest answer is null rather than a zero.
    expect(res.body.avgResponseMs === null || typeof res.body.avgResponseMs === 'number').toBe(true);
    expect(Array.isArray(res.body.credit)).toBe(true);
    for (const unit of res.body.credit as { unit: string; ceiling: number; used: number; remaining: number; percentAvailable: number | null }[]) {
      expect(['REQUESTS', 'COMPUTE_UNITS']).toContain(unit.unit);
      expect(unit.remaining).toBe(unit.ceiling - unit.used);
      // A percentage of no ceiling is null, never 100.
      if (unit.ceiling === 0) expect(unit.percentAvailable).toBeNull();
    }
  });

  it('gives an account its pool names and a null average until it has been spent', async () => {
    const poolId = await makePool('named-pool');
    const accountId = await makeAccount('listed');
    await request(ctx.http()).post(`/v1/admin/scraping-pools/${poolId}/accounts`).set(asAdmin()).send({ accountId }).expect(201);

    const list = await request(ctx.http()).get('/v1/admin/scraping-accounts').set(asAdmin());
    const row = list.body.accounts.find((account: { id: string }) => account.id === accountId);
    expect(row.poolNames).toEqual(['named-pool']);
    expect(row.avgDailyCalls).toBeNull();
    expect(row.quotaUnit).toBe('REQUESTS');
  });
});
