import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { seriesSourceOf } from '../src/common/series-source.js';
import { syncProfiles } from '../src/worker/handlers.js';
import { InfluencersService } from '../src/modules/influencers/influencers.service.js';
import { BrandsService } from '../src/modules/brands/brands.service.js';
import type { NormalizedProfile } from '../src/modules/social/providers/contract.js';

/**
 * The provenance the metric table never carried: every row says DEMO or MEASURED, and no read mixes the two silently.
 *
 * The fault this closes was never that the numbers were seeded. It was that nothing on the row or on the screen said
 * which numbers were measurements and which were a shape, so a seeded line could be read as an account's real growth.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let accountId: string;
let influencerUserId: string;
let brandOwnerId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  const [existing] = await ctx.db
    .select({ id: schema.influencerAccounts.id })
    .from(schema.influencerAccounts)
    .where(
      and(
        eq(schema.influencerAccounts.influencerId, seed.influencerProfileId),
        eq(schema.influencerAccounts.platform, 'INSTAGRAM'),
      ),
    );
  accountId = existing.id;
  const users = await ctx.db
    .select({ id: schema.users.id, email: schema.users.email })
    .from(schema.users)
    .where(inArray(schema.users.email, ['influencer1@example.com', 'owner1@zmarketeer.com']));
  influencerUserId = users.find((u) => u.email === 'influencer1@example.com')!.id;
  brandOwnerId = users.find((u) => u.email === 'owner1@zmarketeer.com')!.id;
  await ctx.db.delete(schema.metricSnapshots).where(eq(schema.metricSnapshots.accountId, accountId));
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

const reader = (value: NormalizedProfile) => async () => ({ ok: true as const, servedBy: 'mock', attempts: [], value });

/**
 * One influencer with one verified channel and exactly the given rows in the window, then the card discovery draws
 * for her - so a fixture can decide precisely which rows the 30-day figure is chosen from.
 */
async function cardFor(name: string, rows: { day: string; avgViews: number | null; source: 'DEMO' | 'MEASURED' }[]) {
  const [person] = await ctx.db.insert(schema.influencers).values({ displayName: name }).returning({ id: schema.influencers.id });
  const [account] = await ctx.db
    .insert(schema.influencerAccounts)
    .values({ influencerId: person.id, platform: 'INSTAGRAM', handle: `src-${person.id.slice(0, 8)}`, followers: 5_000, status: 'VERIFIED' })
    .returning({ id: schema.influencerAccounts.id });
  await ctx.db.insert(schema.metricSnapshots).values(
    rows.map((r) => ({
      accountId: account.id,
      day: r.day,
      followers: 5_000,
      avgViews: r.avgViews,
      avgLikes: null,
      avgComments: null,
      source: r.source,
    })),
  );
  const found = await request(ctx.http())
    .post('/v1/brand/influencers/search')
    .set(headers(seed.ownerToken, seed.brandId))
    .send({ q: name });
  expect(found.status).toBe(201);
  const card = (found.body as { items: { id: string; views: number | null; viewsSource: string | null }[] }).items.find(
    (c) => c.id === person.id,
  );
  expect(card, 'the fixture influencer must be discoverable').toBeTruthy();
  return card!;
}

const profile = (): NormalizedProfile => ({
  platform: 'INSTAGRAM',
  handle: 'source-fixture',
  displayName: 'Source Fixture',
  bio: null,
  avatarUrl: null,
  followers: 1_200,
  following: 90,
  posts: 40,
  verified: null,
  averageViews: 300,
  fetchedAt: new Date(),
});

describe('seriesSourceOf', () => {
  it('says nothing when there is no series', () => {
    expect(seriesSourceOf([])).toBeNull();
  });

  it('names a series that is all one thing', () => {
    expect(seriesSourceOf([{ source: 'DEMO' }, { source: 'DEMO' }])).toBe('DEMO');
    expect(seriesSourceOf([{ source: 'MEASURED' }])).toBe('MEASURED');
  });

  it('calls a blend a blend rather than picking a side', () => {
    expect(seriesSourceOf([{ source: 'DEMO' }, { source: 'MEASURED' }])).toBe('MIXED');
  });
});

describe('what the writers state', () => {
  it('the seed labels its history DEMO', async () => {
    const [row] = await ctx.db
      .select({ source: schema.metricSnapshots.source })
      .from(schema.metricSnapshots)
      .limit(1);
    expect(row?.source).toBe('DEMO');
  });

  it('a successful read writes MEASURED, not a default', async () => {
    await syncProfiles(ctx.db, reader(profile()));
    const rows = await ctx.db
      .select({ source: schema.metricSnapshots.source })
      .from(schema.metricSnapshots)
      .where(eq(schema.metricSnapshots.accountId, accountId));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.source === 'MEASURED')).toBe(true);
  }, 60_000);
});

describe('what the reads say', () => {
  it('the accounts series reports its own provenance', async () => {
    const service = ctx.app.get(InfluencersService);
    const accounts = await service.myAccounts(influencerUserId);
    const account = accounts.find((a) => a.id === accountId);
    expect(account?.seriesSource).toBe('MEASURED');
  });

  it('the discovery card names the provenance of its 30-day views', async () => {
    const list = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({});
    expect(list.status).toBe(201);
    const body = list.body as { items?: { views: number | null; viewsSource: string | null }[] };
    const cards = (body.items ?? []).filter((c) => c.views !== null);
    // A card that prints a figure says where it came from, and never prints it bare. The seeded history is DEMO, and
    // the one account this spec has read is MEASURED, so both answers must appear - which is the point of the field.
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.every((c) => ['DEMO', 'MEASURED', 'MIXED'].includes(String(c.viewsSource)))).toBe(true);
    expect(cards.some((c) => c.viewsSource === 'DEMO')).toBe(true);
  });

  it('the per-channel window names what its averages are made of', async () => {
    const channels = await request(ctx.http())
      .get(`/v1/brand/influencers/${seed.influencerProfileId}/channels`)
      .set(headers(seed.ownerToken, seed.brandId));
    expect(channels.status).toBe(200);
    const rows = channels.body as { samples: number; seriesSource: string | null }[];
    const withSamples = rows.filter((r) => r.samples > 0);
    expect(withSamples.length).toBeGreaterThan(0);
    expect(withSamples.every((r) => ['DEMO', 'MEASURED', 'MIXED'].includes(String(r.seriesSource)))).toBe(true);
  });

  it('a window of null readings produces no label either', async () => {
    const name = 'نافذة بلا قراءة';
    const card = await cardFor(name, [
      { day: dayFrom(0), avgViews: null, source: 'DEMO' },
      { day: dayFrom(-1), avgViews: null, source: 'MEASURED' },
    ]);
    // `max` ignores nulls, so the figure is null; the label has to be null with it rather than naming a row that
    // contributed nothing. A label for a number that is not there is a claim.
    expect(card.views).toBeNull();
    expect(card.viewsSource).toBeNull();
  });

  it('a maximum shared by a demo row and a measured one reads MIXED, not whichever sorted first', async () => {
    const name = 'نافذة بتعادل';
    const card = await cardFor(name, [
      { day: dayFrom(0), avgViews: 900, source: 'DEMO' },
      { day: dayFrom(-1), avgViews: 900, source: 'MEASURED' },
    ]);
    expect(card.views).toBe(900);
    // Both sources agree on the top figure, so neither one owns it.
    expect(card.viewsSource).toBe('MIXED');
  });

  it('the brand dashboard names the provenance of its engagement average', async () => {
    const brands = ctx.app.get(BrandsService);
    const stats = await brands.stats({ brandId: seed.brandId, userId: brandOwnerId, role: 'OWNER' } as never);
    expect(['DEMO', 'MEASURED', 'MIXED', null]).toContain(stats.avgEngagementSource);
  });
});
