import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { BrandSnapshotsService } from '../src/modules/campaigns/brand-snapshots.service.js';
import { AdminOrganizationsService } from '../src/modules/platform/admin-organizations.service.js';
import { ProviderRegistryService } from '../src/modules/social/providers/provider-registry.service.js';
import type { SocialProvider } from '../src/modules/social/providers/contract.js';

/**
 * WORK.md item 25: the brand's followers at a campaign's two ends, through the same orchestrator the influencer
 * reads use.
 *
 * The cases that matter are the ones about not writing a number that is not a measurement: a platform with no
 * provider is excluded rather than waited for, a registered platform that does not answer writes nothing at all,
 * and with no provider registered nothing is written - no null row for the console to filter out.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaignId: string;

/** A provider that answers with a fixed follower count, registered in the same registry the reads use. */
function provider(followers: number | null): SocialProvider {
  return {
    platform: 'INSTAGRAM',
    strategy: 'manual',
    priority: 1,
    capabilities: () => ['PROFILE'] as const,
    async fetchProfile(handle: string) {
      return {
        ok: true as const,
        value: {
          platform: 'INSTAGRAM' as const,
          handle,
          displayName: null,
          bio: null,
          avatarUrl: null,
          followers,
          following: null,
          posts: null,
          verified: null,
          averageViews: null,
          fetchedAt: new Date(),
        },
      };
    },
    async fetchCoverageMetrics() {
      return { ok: false as const, refusal: { type: 'UNSUPPORTED' as const, reason: 'not a coverage provider' } };
    },
  };
}

const withRegistry = (providers: SocialProvider[]) => {
  const registry = new ProviderRegistryService(providers);
  const service = new BrandSnapshotsService(ctx.db, { profile: (platform: string, handle: string) => {
    const chain = providers.filter((p) => p.platform === platform && p.capabilities().includes('PROFILE'));
    if (!chain.length) return Promise.resolve({ ok: false as const, attempts: [], refusal: { type: 'UNSUPPORTED' as const, reason: 'none' } });
    return chain[0]!.fetchProfile(handle);
  } } as never, registry);
  return service;
};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, seed.brandId)).limit(1);
  campaignId = campaign.id;
  // The seed gives the organization no accounts, and a brand that publishes nowhere has no follower count to
  // read: the fixture writes the one row the snapshot is about.
  const [brand] = await ctx.db.select({ organizationId: schema.brands.organizationId }).from(schema.brands).where(eq(schema.brands.id, seed.brandId));
  const existing = await ctx.db
    .select()
    .from(schema.organizationAccounts)
    .where(eq(schema.organizationAccounts.organizationId, brand.organizationId));
  if (!existing.length) {
    await ctx.db.insert(schema.organizationAccounts).values({ organizationId: brand.organizationId, platform: 'INSTAGRAM', handle: 'brand-fixture' });
  }
  // The seed already wrote BEFORE and AFTER rows for its campaigns. These cases are about what this service
  // writes, so they start from none and count what it adds.
  await ctx.db.delete(schema.brandSnapshots).where(eq(schema.brandSnapshots.campaignId, campaignId));
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

const snapshots = (kind: 'BEFORE' | 'AFTER') =>
  ctx.db.select().from(schema.brandSnapshots).where(and(eq(schema.brandSnapshots.campaignId, campaignId), eq(schema.brandSnapshots.kind, kind)));

describe('the brand snapshot', () => {
  it('writes nothing when no provider is registered, rather than a row the console filters out', async () => {
    const outcome = await withRegistry([]).capture(campaignId, 'BEFORE');
    expect(outcome.written).toBe(false);
    expect(outcome).toMatchObject({ reason: 'NO_PROVIDER' });
    expect(await snapshots('BEFORE')).toHaveLength(0);
  });

  it('writes the number the registered provider answered, once a provider exists', async () => {
    const outcome = await withRegistry([provider(48_000)]).capture(campaignId, 'BEFORE');
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ written: true, followers: 48_000, platforms: ['INSTAGRAM'] });
    const rows = await snapshots('BEFORE');
    expect(rows).toHaveLength(1);
    expect(rows[0].followers).toBe(48_000);
  });

  it('writes nothing when a registered provider answers without a follower count', async () => {
    const outcome = await withRegistry([provider(null)]).capture(campaignId, 'AFTER');
    expect(outcome.written).toBe(false);
    expect(await snapshots('AFTER')).toHaveLength(0);
  });

  it('tells the console why the growth block is empty, as one of five facts', async () => {
    const [brand] = await ctx.db.select({ organizationId: schema.brands.organizationId }).from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    const organizationId = brand.organizationId;
    const readOrg = () =>
      request(ctx.http()).get(`/v1/admin/organizations/${organizationId}`).set({ Authorization: `Bearer ${seed.adminToken}` });

    // The seed wrote both ends over the same accounts, so growth has a number and no reason is returned for it.
    const withGrowth = await readOrg();
    expect(withGrowth.status).toBe(200);
    expect(withGrowth.body.brandGrowth).not.toBeNull();
    expect(withGrowth.body.brandGrowthState).toBeNull();

    // No AFTER anywhere and no provider registered: the block is empty because nothing can read it.
    await ctx.db.delete(schema.brandSnapshots).where(eq(schema.brandSnapshots.kind, 'AFTER'));
    expect((await readOrg()).body.brandGrowthState).toBe('NO_PROVIDER');

    // A provider registered and no snapshot at all is time: the first campaign has not closed yet.
    await ctx.db.delete(schema.brandSnapshots);
    const withProvider = new AdminOrganizationsService(ctx.db, new ProviderRegistryService([provider(48_000)]));
    expect((await withProvider.organization(organizationId)).brandGrowthState).toBe('NO_READ_YET');

    // A campaign that is running has its BEFORE and no AFTER. That is a comparison that has not happened yet,
    // not a failure, and it must not read as one.
    await ctx.db.insert(schema.brandSnapshots).values({ campaignId, kind: 'BEFORE', followers: 1000, accountIds: ['11111111-1111-4111-8111-111111111111'], capturedAt: new Date() });
    expect((await withProvider.organization(organizationId)).brandGrowthState).toBe('AWAITING_PAIR');

    // Both ends on file, over different accounts: the audience changed shape between the two readings, so the
    // difference is not growth and no figure is offered.
    await ctx.db.insert(schema.brandSnapshots).values({ campaignId, kind: 'AFTER', followers: 5000, accountIds: ['22222222-2222-4222-8222-222222222222'], capturedAt: new Date() });
    const changed = await withProvider.organization(organizationId);
    expect(changed.brandGrowth).toBeNull();
    expect(changed.brandGrowthState).toBe('COVERAGE_CHANGED');
  });

  it('does not read a second platform appearing as growth when no account gained a follower', async () => {
    // The defect this column exists for: the same accounts at both ends, and a new one that became readable in
    // between. The total rises by the new account's followers; nobody's audience grew.
    await ctx.db.delete(schema.brandSnapshots);
    const accountA = '11111111-1111-4111-8111-111111111111';
    const accountB = '33333333-3333-4333-8333-333333333333';
    await ctx.db.insert(schema.brandSnapshots).values([
      { campaignId, kind: 'BEFORE', followers: 10_000, accountIds: [accountA], capturedAt: new Date(Date.now() - 86_400_000) },
      { campaignId, kind: 'AFTER', followers: 12_000, accountIds: [accountA, accountB], capturedAt: new Date() },
    ]);
    const [brand] = await ctx.db.select({ organizationId: schema.brands.organizationId }).from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    const read = await new AdminOrganizationsService(ctx.db, new ProviderRegistryService([provider(48_000)])).organization(brand.organizationId);
    expect(read.brandGrowth).toBeNull();
    expect(read.brandGrowthState).toBe('COVERAGE_CHANGED');
  });
});
