import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The organisation's performance block, as counts rather than as a score.
 *
 * The frame draws a performance figure; a single number built from these counts would be a weighting nobody has
 * chosen, so the read answers the counts and the two rates that need no weighting. `null` on a rate means its
 * denominator is zero, which is a different statement from zero.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let organizationId: string;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  const [org] = await ctx.db
    .select({ id: schema.organizations.id })
    .from(schema.organizations)
    .innerJoin(schema.brands, eq(schema.brands.organizationId, schema.organizations.id))
    .where(eq(schema.brands.id, seed.brandId));
  organizationId = org!.id;
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the organisation detail', () => {
  it('carries the counts behind the performance block, and rates that are null when they have no denominator', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/organizations/${organizationId}`).set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const performance = res.body.performance as {
      campaigns: { total: number; active: number; completed: number; cancelled: number };
      invitations: { sent: number; accepted: number; declined: number; expired: number };
      acceptanceRate: number | null;
      completionRate: number | null;
    };
    expect(performance).toBeDefined();
    // The seed's campaigns are live, so nothing has ended and the completion rate has no denominator.
    expect(performance.campaigns.total).toBeGreaterThan(0);
    if (performance.campaigns.completed + performance.campaigns.cancelled === 0) expect(performance.completionRate).toBeNull();
    // The acceptance rate is arithmetic over two counts that are both in the payload, so a screen can check it.
    if (performance.invitations.sent > 0) {
      expect(performance.acceptanceRate).toBeCloseTo(performance.invitations.accepted / performance.invitations.sent, 2);
    } else {
      expect(performance.acceptanceRate).toBeNull();
    }
  });

  it('counts a finished campaign in the completion rate once one ends', async () => {
    const before = await request(ctx.http()).get(`/v1/admin/organizations/${organizationId}`).set(admin());
    const total = before.body.performance.campaigns.total as number;
    const completedBefore = before.body.performance.campaigns.completed as number;
    const cancelledBefore = before.body.performance.campaigns.cancelled as number;
    const [campaign] = await ctx.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .where(eq(schema.brands.organizationId, organizationId))
      .limit(1);
    await ctx.db.update(schema.campaigns).set({ status: 'COMPLETED' }).where(eq(schema.campaigns.id, campaign!.id));
    const after = await request(ctx.http()).get(`/v1/admin/organizations/${organizationId}`).set(admin());
    expect(after.body.performance.campaigns.total).toBe(total);
    // One more than the seed had: the count is what the read answers, and the rate is that count over everything
    // that has ended, so a seed with a finished campaign moves both rather than pinning them to this test's row.
    expect(after.body.performance.campaigns.completed).toBe(completedBefore + 1);
    expect(after.body.performance.completionRate).toBeCloseTo((completedBefore + 1) / (completedBefore + 1 + cancelledBefore), 3);
  });
});
