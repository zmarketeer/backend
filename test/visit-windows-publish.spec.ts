import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * Publish is the third writer of visit windows, and the only one that runs without a brand asking for
 * it. These cases pin the two things that makes it safe: it fills a branch that has none, it never
 * touches a branch whose capacity the brand set, and it refuses a branch that prints visit hours it
 * cannot turn into a single window.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const branchId = () => seed.branchIds[0];

async function clearWindows() {
  await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));
}

async function setHours(rows: { kind: 'OPENING' | 'VISIT'; dayOfWeek: number; isClosed: boolean; opensAt: string | null; closesAt: string | null }[]) {
  await ctx.db.delete(schema.branchWorkingHours).where(eq(schema.branchWorkingHours.branchId, branchId()));
  await ctx.db.insert(schema.branchWorkingHours).values(rows.map((r) => ({ branchId: branchId(), ...r })));
}

/** A draft campaign for the branch under test, with no queued invitees: publish alone is the subject. */
async function draftCampaignForBranch(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ name, startsOn: '2026-12-10', endsOn: '2026-12-31', budget: 50000, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  // The campaign is created against the brand's default branch, which is the one these cases edit.
  const linked = await ctx.db
    .select({ branchId: schema.campaignBranches.branchId })
    .from(schema.campaignBranches)
    .where(and(eq(schema.campaignBranches.campaignId, created.body.id), eq(schema.campaignBranches.branchId, branchId())));
  expect(linked).toHaveLength(1);
  return created.body.id as string;
}

/** The platform's own door to ACTIVE, which is the one a brand cannot use. */
const publish = (campaignId: string) =>
  request(ctx.http()).post(`/v1/admin/campaigns/${campaignId}/status`).set(admin()).send({ status: 'ACTIVE' });

const windowsOfBranch = () =>
  ctx.db.select().from(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));

beforeEach(async () => {
  await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId()));
}, 60000);

describe('visit windows derived at publish', () => {
  it('fills a branch that prints visit hours and has none, and says what it derived', async () => {
    await setHours([
      { kind: 'OPENING', dayOfWeek: 0, isClosed: false, opensAt: '10:00', closesAt: '23:00' },
      { kind: 'OPENING', dayOfWeek: 1, isClosed: false, opensAt: '10:00', closesAt: '23:00' },
      { kind: 'VISIT', dayOfWeek: 0, isClosed: false, opensAt: '16:00', closesAt: '19:00' },
      { kind: 'VISIT', dayOfWeek: 1, isClosed: false, opensAt: '16:00', closesAt: '19:00' },
    ]);
    const campaignId = await draftCampaignForBranch('حملة اشتقاق النوافذ');

    const published = await publish(campaignId);
    expect(published.status).toBe(201);
    const derived = published.body.derivedVisitWindows as { dayOfWeek: number; startsAt: string; endsAt: string; maxVisitors: number }[];
    expect(derived).toHaveLength(2);
    expect(derived.map((w) => w.dayOfWeek).sort()).toEqual([0, 1]);
    expect(derived[0].maxVisitors).toBe(1);
    expect(derived[0].startsAt.slice(0, 5)).toBe('16:00');
    expect(derived[0].endsAt.slice(0, 5)).toBe('19:00');

    const stored = await windowsOfBranch();
    expect(stored).toHaveLength(2);
    expect(stored.every((w) => w.maxVisitors === 1)).toBe(true);
  });

  it('leaves a capacity the brand set exactly where it was', async () => {
    await setHours([{ kind: 'VISIT', dayOfWeek: 0, isClosed: false, opensAt: '16:00', closesAt: '19:00' }]);
    await ctx.db.insert(schema.visitWindows).values({ branchId: branchId(), dayOfWeek: 0, startsAt: '16:00', endsAt: '19:00', maxVisitors: 6 });
    const campaignId = await draftCampaignForBranch('حملة بسعة مضبوطة');

    const published = await publish(campaignId);
    expect(published.status).toBe(201);
    expect(published.body.derivedVisitWindows).toEqual([]);
    const stored = await windowsOfBranch();
    expect(stored).toHaveLength(1);
    expect(stored[0].maxVisitors).toBe(6);
  });

  it('refuses to publish a branch that prints open visit hours it cannot derive, and names it', async () => {
    // An open visit day with no times is the state this guard exists for: the branch promises visits
    // and there is no window to book.
    await setHours([
      { kind: 'VISIT', dayOfWeek: 0, isClosed: false, opensAt: null, closesAt: null },
      { kind: 'VISIT', dayOfWeek: 3, isClosed: true, opensAt: null, closesAt: null },
    ]);
    const campaignId = await draftCampaignForBranch('حملة بلا نوافذ');

    const refused = await publish(campaignId);
    expect(refused.status).toBe(409);
    expect(String(refused.body.message)).toContain('الأربعاء');
    expect(await windowsOfBranch()).toHaveLength(0);

    const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
    expect(campaign.status).toBe('DRAFT');
  });

  it('publishes a branch that makes no visit promise at all', async () => {
    await setHours([{ kind: 'OPENING', dayOfWeek: 0, isClosed: false, opensAt: '10:00', closesAt: '23:00' }]);
    const campaignId = await draftCampaignForBranch('حملة بلا مواعيد زيارة');

    const published = await publish(campaignId);
    expect(published.status).toBe(201);
    expect(published.body.derivedVisitWindows).toEqual([]);
    expect(await windowsOfBranch()).toHaveLength(0);
  });
});
