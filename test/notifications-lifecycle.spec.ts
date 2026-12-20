import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, ne } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { sweepNoShows } from '../src/worker/handlers.js';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';
import type { BrandContext } from '../src/common/auth.types.js';

let ctx: TestCtx;
let campaigns: CampaignsService;
let seed: Awaited<ReturnType<typeof seededContext>>;
let brandUserIds: string[];

const brand = (brandId: string): BrandContext => ({ brandId, role: 'ORG_OWNER' as never, branchIds: [] });
const rowsFor = async (userId: string, category: 'campaigns' | 'branches_visits') =>
  (await ctx.db.select().from(schema.notifications).where(eq(schema.notifications.userId, userId))).filter(
    (r) => r.category === category,
  );

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
  campaigns = ctx.app.get(CampaignsService);
  brandUserIds = (
    await ctx.db.select({ userId: schema.brandMembers.userId }).from(schema.brandMembers).where(eq(schema.brandMembers.brandId, seed.brandId))
  ).map((r) => r.userId);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('the campaign-status and no-show emitters', () => {
  it('tells the brand when the platform moves its campaign, and not when it moves it itself', async () => {
    const [own] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, seed.brandId));
    await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, own.id));
    const before = (await rowsFor(brandUserIds[0], 'campaigns')).length;

    // The brand pausing its own campaign is not news to the brand.
    await campaigns.transition(brand(seed.brandId), own.id, 'PAUSED');
    expect((await rowsFor(brandUserIds[0], 'campaigns')).length).toBe(before);

    // The platform pausing it is.
    await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, own.id));
    await campaigns.adminTransition(own.id, 'PAUSED');
    for (const userId of brandUserIds) {
      const rows = await rowsFor(userId, 'campaigns');
      expect(rows.length).toBe(before + 1);
      expect(rows.some((r) => r.statusLabel === 'متوقفة مؤقتاً')).toBe(true);
    }
  });

  it('tells the brand about a booked visit nobody turned up for', async () => {
    const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId,
      (await ctx.db.select({ id: schema.campaigns.id }).from(schema.campaigns).where(eq(schema.campaigns.brandId, seed.brandId)))[0].id));
    await ctx.db
      .update(schema.invitations)
      .set({ executionStatus: 'BOOKED', visitAt: new Date(Date.now() - 3 * 86_400_000) })
      .where(eq(schema.invitations.id, invitation.id));
    // The seed leaves other booked visits whose day has already ended, and the sweep marks those too - after
    // midnight every seeded visit from yesterday qualifies, so a bare "one more row" measured the seed rather
    // than this rule. Move them out of reach; the visit under test is the only one that can be swept.
    await ctx.db
      .update(schema.invitations)
      .set({ visitAt: new Date(Date.now() + 7 * 86_400_000) })
      .where(and(eq(schema.invitations.executionStatus, 'BOOKED'), ne(schema.invitations.id, invitation.id)));

    const before = (await rowsFor(brandUserIds[0], 'branches_visits')).length;

    const result = await sweepNoShows(ctx.db, new Date());
    expect(result.noShow).toBeGreaterThan(0);

    for (const userId of brandUserIds) {
      const rows = await rowsFor(userId, 'branches_visits');
      expect(rows.length).toBe(before + 1);
      expect(rows[0].statusLabel).toBe('عدم حضور');
    }
  });
});
