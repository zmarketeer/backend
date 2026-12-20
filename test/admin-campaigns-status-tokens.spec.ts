import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * `status` on the admin campaign list takes a real status or one of the two words the console uses.
 *
 * The screen has two chips, نشطة and منتهية, and the row beside them carries two counts. Before this, `status` was a
 * bare string the service quietly ignored when it did not recognise it: `status=live` returned every campaign on the
 * platform with the chip still drawn, which is the failure that looks like a working list. So the assertions here are
 * both halves of the same rule - the token selects the set it names, and a value that is neither a status nor a token
 * is refused instead of ignored.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let brandId: string;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

/** One campaign per status, so every set has exactly one member the test can look for. */
const created: Record<string, string> = {};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  const [brand] = await ctx.db.select({ id: schema.brands.id }).from(schema.brands).limit(1);
  brandId = brand.id;
  for (const status of ['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELED', 'DRAFT'] as const) {
    const [row] = await ctx.db
      .insert(schema.campaigns)
      .values({
        brandId,
        name: `حملة ${status}`,
        currency: 'EGP',
        budget: 1_000,
        status,
        startsOn: '2026-12-01',
        endsOn: '2026-12-31',
      })
      .returning({ id: schema.campaigns.id });
    created[status] = row.id;
  }
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

const list = (query: string) => request(ctx.http()).get(`/v1/admin/campaigns?pageSize=100&${query}`).set(admin());

describe('the status tokens', () => {
  it('reads live as ACTIVE and PAUSED, and nothing else', async () => {
    const res = await list('status=live');
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const ids = res.body.items.map((row: { id: string }) => row.id);
    expect(ids).toContain(created.ACTIVE);
    expect(ids).toContain(created.PAUSED);
    expect(ids).not.toContain(created.COMPLETED);
    expect(ids).not.toContain(created.CANCELED);
    // A draft is neither live nor finished, which is why the two counts do not add up to campaignCount.
    expect(ids).not.toContain(created.DRAFT);
    // The total is the filtered total, not the platform's: the console pages on this number.
    expect(res.body.total).toBe(res.body.items.length);
    expect(res.body.items.every((row: { status: string }) => ['ACTIVE', 'PAUSED'].includes(row.status))).toBe(true);
  });

  it('reads finished as COMPLETED and CANCELED', async () => {
    const res = await list('status=finished');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((row: { id: string }) => row.id);
    expect(ids).toContain(created.COMPLETED);
    expect(ids).toContain(created.CANCELED);
    expect(ids).not.toContain(created.ACTIVE);
    expect(ids).not.toContain(created.PAUSED);
    expect(ids).not.toContain(created.DRAFT);
  });

  it('still takes a real status as exactly itself', async () => {
    const res = await list('status=ACTIVE');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((row: { id: string }) => row.id);
    expect(ids).toContain(created.ACTIVE);
    expect(ids).not.toContain(created.PAUSED);
  });

  it('adds the two groups up to what the filters match, with no campaign counted twice', async () => {
    const live = await list('status=live');
    const finished = await list('status=finished');
    const everything = await list('');
    expect(live.body.total + finished.body.total).toBeLessThan(everything.body.total);
    const overlap = live.body.items.filter((row: { id: string }) => finished.body.items.some((other: { id: string }) => other.id === row.id));
    expect(overlap).toEqual([]);
  });
});

describe('a status that is neither a status nor a token', () => {
  it('is refused by name rather than ignored', async () => {
    const res = await list('status=livee');
    // This is the whole point: ignoring it returned the entire platform's campaigns while the screen drew a filter
    // chip, so the list looked filtered and was not.
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('live');
  });

  it('does not quietly answer the unfiltered list', async () => {
    const refused = await list('status=nonsense');
    const everything = await list('');
    expect(refused.status).not.toBe(200);
    expect(everything.status).toBe(200);
    expect(everything.body.total).toBeGreaterThan(0);
  });
});
