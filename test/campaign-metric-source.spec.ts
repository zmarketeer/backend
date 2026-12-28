import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { CampaignMetricsService } from '../src/modules/campaigns/campaign-metrics.service.js';
import { buildDocument } from '../src/bootstrap.js';

/**
 * Where a campaign's daily figures came from, on the two reads the report screen draws from.
 *
 * The fault this closes: the report and its series carried no source at all, so a seeded campaign's invented history
 * was drawn exactly like a reading. Nothing in the response contradicted it, and the screen had nothing to label.
 *
 * The rule, in three parts: a writer states its source, a row that carries two kinds of figure says MIXED, and a row
 * nobody labelled is unknown rather than guessed - on the day and for the window.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

async function newCampaign(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(-9), endsOn: dayFrom(21), budget: 30000, landingUrl: 'https://example.com/src' });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

const report = (id: string) => request(ctx.http()).get(`/v1/brand/campaigns/${id}/report`).set(brand());
const series = (id: string) => request(ctx.http()).get(`/v1/brand/campaigns/${id}/series?days=365`).set(brand());

describe('the seed says what it wrote', () => {
  it('labels all fourteen of a demo campaign\'s days DEMO, and both reads say so', async () => {
    // The demo campaign the seed built, found by the rows rather than by a name that can be renamed.
    const [demo] = await ctx.db
      .select({ campaignId: schema.campaignDailyMetrics.campaignId, rows: sql<number>`count(*)::int` })
      .from(schema.campaignDailyMetrics)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignDailyMetrics.campaignId))
      .where(and(eq(schema.campaigns.brandId, seed.brandId), eq(schema.campaignDailyMetrics.source, 'DEMO')))
      .groupBy(schema.campaignDailyMetrics.campaignId);
    expect(demo.rows).toBe(14);

    const rep = await report(demo.campaignId);
    expect(rep.status).toBe(200);
    expect(rep.body.seriesSource).toBe('DEMO');
    expect(rep.body.daily).toHaveLength(14);
    expect(rep.body.daily.every((d: any) => d.source === 'DEMO')).toBe(true);

    const ser = await series(demo.campaignId);
    expect(ser.status).toBe(200);
    expect(ser.body.seriesSource).toBe('DEMO');
    expect(ser.body.days.every((d: any) => d.source === 'DEMO')).toBe(true);
  });
});

describe('a real event says what it is', () => {
  it('writes MEASURED on a day nothing had written yet, and the reads report MEASURED', async () => {
    const id = await newCampaign('Measured campaign');
    await ctx.app.get(CampaignMetricsService).bumpMetric(id, { clicks: 1 });

    const [row] = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, id), eq(schema.campaignDailyMetrics.day, dayFrom(0))));
    expect(row.source).toBe('MEASURED');

    const rep = await report(id);
    expect(rep.body.seriesSource).toBe('MEASURED');
    expect(rep.body.daily).toHaveLength(1);
    expect(rep.body.daily[0]).toMatchObject({ clicks: 1, source: 'MEASURED' });
  });

  it('turns the seed\'s own day MIXED when a real click lands on it, and never relabels a measured row', async () => {
    const id = await newCampaign('Mixed campaign');
    const today = dayFrom(0);
    await ctx.db.insert(schema.campaignDailyMetrics).values({ campaignId: id, day: today, reach: 900, clicks: 10, source: 'DEMO' });

    const metrics = ctx.app.get(CampaignMetricsService);
    await metrics.bumpMetric(id, { clicks: 1 });
    const [row] = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, id), eq(schema.campaignDailyMetrics.day, today)));
    // The seed's figure and a real click now sit on one row: neither word alone is true, and the click is still counted.
    expect(row).toMatchObject({ source: 'MIXED', clicks: 11, reach: 900 });

    const rep = await report(id);
    expect(rep.body.seriesSource).toBe('MIXED');
    expect(rep.body.daily[0].source).toBe('MIXED');

    // A second real click on an already-mixed row leaves it mixed; it does not become a measurement.
    await metrics.bumpMetric(id, { clicks: 1 });
    const [again] = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, id), eq(schema.campaignDailyMetrics.day, today)));
    expect(again).toMatchObject({ source: 'MIXED', clicks: 12 });

    // And a measured row that is bumped again stays MEASURED: one measurement plus another is still a measurement.
    const measured = await newCampaign('Measured twice');
    await metrics.bumpMetric(measured, { visits: 1 });
    await metrics.bumpMetric(measured, { visits: 1 });
    const [twice] = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(eq(schema.campaignDailyMetrics.campaignId, measured));
    expect(twice).toMatchObject({ source: 'MEASURED', visits: 2 });
  });
});

describe('a row nobody labelled is unknown, not guessed', () => {
  it('reports a null source per day and a null window, and MIXED beside a labelled day', async () => {
    const id = await newCampaign('Unlabelled campaign');
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId: id, day: '2026-12-02', reach: 100 },
      { campaignId: id, day: '2026-12-03', reach: 150 },
    ]);

    const unknown = await series(id);
    expect(unknown.status).toBe(200);
    // Two points, neither labelled: the window is not DEMO and it is not MEASURED - nobody said.
    expect(unknown.body.seriesSource).toBeNull();
    expect(unknown.body.days.map((d: any) => d.source)).toEqual([null, null]);
    expect((await report(id)).body.seriesSource).toBeNull();

    // One labelled day beside an unlabelled one is not "all demo": the line holds a figure nobody vouched for.
    await ctx.db
      .update(schema.campaignDailyMetrics)
      .set({ source: 'DEMO' })
      .where(and(eq(schema.campaignDailyMetrics.campaignId, id), eq(schema.campaignDailyMetrics.day, '2026-12-02')));
    const mixed = await report(id);
    expect(mixed.body.seriesSource).toBe('MIXED');
    expect(mixed.body.daily.map((d: any) => d.source)).toEqual(['DEMO', null]);
  });

  it('says nothing about a campaign with no rows at all', async () => {
    const id = await newCampaign('Empty campaign');
    const rep = await report(id);
    expect(rep.status).toBe(200);
    expect(rep.body.seriesSource).toBeNull();
    expect(rep.body.daily).toEqual([]);
    const ser = await series(id);
    expect(ser.body.seriesSource).toBeNull();
    expect(ser.body.days).toEqual([]);
  });
});

/**
 * The document is what a generated client is built from, and the portal reads this field through one. A response
 * schema that omits the field leaves the field reachable on the wire and invisible to the client, which is the same
 * thing as missing from the caller's side.
 */
describe('the document describes the field both reads send', () => {
  it('declares the source on the report and on the series', () => {
    const doc = buildDocument(ctx.app) as any;
    // The response is a $ref into components, and an array field is a { type: 'array', items } node, so walking to a
    // nested property means following both.
    const resolve = (node: any): any => {
      if (!node) return node;
      const ref = node.$ref as string | undefined;
      if (!ref) return node;
      return ref.split('/').slice(2).reduce((n: any, key: string) => n?.[key], doc.components);
    };
    const prop = (path: string, name: string) => {
      const schema = doc.paths[path].get.responses['200'].content['application/json'].schema;
      return name.split('.').reduce<any>((node, key) => {
        const found = resolve(node);
        return key === 'items' ? found?.items : found?.properties?.[key];
      }, schema);
    };
    expect(prop('/v1/brand/campaigns/{id}/report', 'seriesSource')).toBeTruthy();
    expect(prop('/v1/brand/campaigns/{id}/report', 'daily.items.source')).toBeTruthy();
    expect(prop('/v1/brand/campaigns/{id}/series', 'seriesSource')).toBeTruthy();
    expect(prop('/v1/brand/campaigns/{id}/series', 'days.items.source')).toBeTruthy();
  });
});
