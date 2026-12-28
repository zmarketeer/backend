import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, dayFrom, headers, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { BrandsService } from '../src/modules/brands/brands.service.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';

/**
 * A branch-scoped read must not return the brand.
 *
 * `stats` and `budgetByCurrency` filtered on `brand_id` alone while `requireBranch()` and the branch list honoured
 * `ctx.branchIds`. Harmless while every role that reaches them is brand-wide, and a lie the moment a scoped grant
 * exists: a branch staff member would read the whole brand's numbers under a branch label. These tests build the
 * two worlds - a campaign in her branch, a campaign in another - and hold both reads to the scope.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
let secondBranchId: string;

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());

  const [second] = await ctx.db
    .insert(schema.branches)
    .values({ brandId: seed.brandId, name: 'فرع تاني', countryCode: 'EG', city: 'الجيزة', currency: 'EGP', isDefault: false })
    .returning({ id: schema.branches.id });
  secondBranchId = second.id;

  const make = async (name: string, branchId: string, budget: number) => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name,
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        compensation: 'CASH',
        budget,
        paymentModel: 'CAMPAIGN_TOTAL',
        landingUrl: 'https://example.com/landing',
        branchIds: [branchId],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.id as string;
  };
  await make(`حملة الفرع ${Math.random().toString(36).slice(2, 6)}`, seed.branchIds[0], 11_000);
  await make(`حملة الفرع التاني ${Math.random().toString(36).slice(2, 6)}`, secondBranchId, 77_000);
}, 240_000);

afterAll(async () => {
  await ctx.close();
});


describe('a branch-scoped read', () => {
  /** The service itself, because today the routes refuse a staff member: the scope has to be proved where it lives. */
  const service = () => ctx.app.get(BrandsService);
  // Lazy: the seed exists only after beforeAll, and a describe body runs before it.
  const scoped = () => ({ brandId: seed.brandId, role: 'BRANCH_STAFF' as const, branchIds: [seed.branchIds[0]] });
  const wide = () => ({ brandId: seed.brandId, role: 'ORG_OWNER' as const, branchIds: [seed.branchIds[0], secondBranchId] });

  it('sums only the budget of the campaigns in her branch', async () => {
    const wideRows = await service().budgetByCurrency(wide() as never);
    const wideTotal = wideRows.reduce((sum, row) => sum + row.totalBudget, 0);
    const scopedRows = await service().budgetByCurrency(scoped() as never);
    const scopedTotal = scopedRows.reduce((sum, row) => sum + row.totalBudget, 0);
    // The other branch's 77,000 must not be in it. Without the scope this reads the brand and the two totals match.
    expect(wideTotal).toBeGreaterThanOrEqual(88_000);
    expect(scopedTotal).toBe(wideTotal - 77_000);
    expect(scopedTotal).toBeGreaterThanOrEqual(11_000);
  });

  it('counts only the campaigns in her branch, which the null says out loud', async () => {
    // A branch with no campaign at all: brand-wide the read finds campaigns and reports zero participants, while a
    // scoped read finds none and reports null, because "nobody" and "no campaign" are different answers.
    const [empty] = await ctx.db
      .insert(schema.branches)
      .values({ brandId: seed.brandId, name: 'فرع فاضي', countryCode: 'EG', city: 'الجيزة', currency: 'EGP', isDefault: false })
      .returning({ id: schema.branches.id });

    const wideStats = await service().stats(wide() as never);
    const emptyStats = await service().stats({ brandId: seed.brandId, role: 'BRANCH_STAFF', branchIds: [empty.id] } as never);
    expect(wideStats.participatingInfluencers).toBeGreaterThan(0);
    // Without the scope this is 0, because the read would find the brand's campaigns. With it, null.
    expect(emptyStats.participatingInfluencers).toBeNull();
  });

});

describe('a campaign that runs in more than one branch', () => {
  const service = () => ctx.app.get(CampaignsService);
  const scoped = () => ({ brandId: seed.brandId, role: 'BRANCH_STAFF' as const, branchIds: [seed.branchIds[0]] });
  const wide = () => ({ brandId: seed.brandId, role: 'ORG_OWNER' as const, branchIds: [seed.branchIds[0], secondBranchId] });

  it('appears to a branch reader, labelled with how many branches it runs in', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name: `حملة مشتركة ${Math.random().toString(36).slice(2, 6)}`,
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        compensation: 'CASH',
        budget: 5_000,
        paymentModel: 'CAMPAIGN_TOTAL',
        landingUrl: 'https://example.com/landing',
        branchIds: [seed.branchIds[0], secondBranchId],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;

    const detail = await service().detail(scoped() as never, id);
    // She sees it, because she has work in it - and the row says it is shared rather than pretending to be hers alone.
    expect(detail.branchCount).toBe(2);
    expect(detail.figuresScopedToBranches).toBe(true);

    const owner = await service().detail(wide() as never, id);
    expect(owner.branchCount).toBe(2);
    expect(owner.figuresScopedToBranches).toBe(false);
  });

  it('does not appear to a branch reader when it does not touch her branch', async () => {
    const [third] = await ctx.db
      .insert(schema.branches)
      .values({ brandId: seed.brandId, name: 'فرع تالت', countryCode: 'EG', city: 'الجيزة', currency: 'EGP', isDefault: false })
      .returning({ id: schema.branches.id });
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name: `حملة بعيدة ${Math.random().toString(36).slice(2, 6)}`,
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        compensation: 'CASH',
        budget: 6_000,
        paymentModel: 'CAMPAIGN_TOTAL',
        landingUrl: 'https://example.com/landing',
        branchIds: [third.id],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const mine = await service().list(scoped() as never);
    expect((mine as { id: string }[]).some((row) => row.id === created.body.id)).toBe(false);
    const all = await service().list(wide() as never);
    expect((all as { id: string }[]).some((row) => row.id === created.body.id)).toBe(true);
  });

  it('gives her her branch invitations, not the campaign participants', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name: `حملة الدعوات ${Math.random().toString(36).slice(2, 6)}`,
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        compensation: 'CASH',
        budget: 9_000,
        paymentModel: 'CAMPAIGN_TOTAL',
        landingUrl: 'https://example.com/landing',
        branchIds: [seed.branchIds[0], secondBranchId],
      });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    // One influencer cannot be invited to the same campaign twice, so the second branch gets a second person.
    const [other] = await ctx.db
      .insert(schema.influencers)
      .values({ displayName: `مؤثرة تانية ${Math.random().toString(36).slice(2, 6)}`, countryCode: 'EG', city: 'القاهرة', isVisible: true, approvalStatus: 'APPROVED' })
      .returning({ id: schema.influencers.id });
    await ctx.db.insert(schema.invitations).values([
      { campaignId: id, influencerId: seed.influencerProfileId, branchId: seed.branchIds[0], status: 'PENDING', offerSource: 'NONE', expiresAt: new Date(Date.now() + 86_400_000) },
      { campaignId: id, influencerId: other.id, branchId: secondBranchId, status: 'PENDING', offerSource: 'NONE', expiresAt: new Date(Date.now() + 86_400_000) },
    ]);

    const hers = await service().detail(scoped() as never, id);
    const all = await service().detail(wide() as never, id);
    expect(hers.invitations).toHaveLength(1);
    expect(all.invitations).toHaveLength(2);
  });
});
