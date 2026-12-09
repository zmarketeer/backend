import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let coverageId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
  // A coverage the demo brand can read: the queue is per brand, so the row has to be its own.
  const [row] = await ctx.db
    .select({ id: schema.coverages.id })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.campaigns.brandId, seed.brandId))
    .limit(1);
  coverageId = row.id;
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the post counters on a coverage', () => {
  it('starts with no reading at all, not with zeros', async () => {
    const res = await request(ctx.http()).get('/v1/brand/coverages/search').set(headers(seed.ownerToken, seed.brandId));
    expect(res.status).toBe(200);
    const row = res.body.items.find((item: { id: string }) => item.id === coverageId);
    expect(row).toBeTruthy();
    expect(row.views).toBeNull();
    expect(row.likes).toBeNull();
    expect(row.comments).toBeNull();
    expect(row.metricsReadAt).toBeNull();
  });

  it('takes the figures the platform read, and the brand reads them back', async () => {
    const res = await request(ctx.http())
      .post(`/v1/admin/coverages/${coverageId}/metrics`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ views: 12400, likes: 512, comments: 37 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ views: 12400, likes: 512, comments: 37 });
    expect(res.body.metricsReadAt).not.toBeNull();

    const read = await request(ctx.http()).get('/v1/brand/coverages/search').set(headers(seed.ownerToken, seed.brandId));
    const row = read.body.items.find((item: { id: string }) => item.id === coverageId);
    expect(row).toMatchObject({ views: 12400, likes: 512, comments: 37 });
  });

  it('leaves a figure it could not read null, and keeps the reason', async () => {
    // Instagram hides views on a private account: the note is the only thing a reader can record.
    const res = await request(ctx.http())
      .post(`/v1/admin/coverages/${coverageId}/metrics`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ likes: 44, comments: 2, note: 'الحساب خاص: المشاهدات غير متاحة' });
    expect(res.status).toBe(201);
    expect(res.body.views).toBeNull();
    expect(res.body.likes).toBe(44);
    expect(res.body.metricsNote).toContain('المشاهدات');
  });

  it('carries what was recorded into the admin queue row', async () => {
    // The console draws the row from this payload, so a figure the platform recorded has to be here
    // or the row says nothing was recorded on a row that was.
    const [current] = await ctx.db
      .select({ status: schema.coverages.status })
      .from(schema.coverages)
      .where(eq(schema.coverages.id, coverageId));
    const res = await request(ctx.http())
      .get('/v1/admin/coverages')
      .query({ status: current.status, pageSize: 100 })
      .set({ Authorization: `Bearer ${seed.adminToken}` });
    expect(res.status).toBe(200);
    const item = res.body.items.find((row: { id: string }) => row.id === coverageId);
    expect(item).toBeTruthy();
    expect(item).toMatchObject({ views: null, likes: 44, comments: 2 });
    expect(item.metricsNote).toContain('المشاهدات');
    expect(item.metricsReadAt).not.toBeNull();
  });

  it('is not a route the influencer or the brand can write', async () => {
    for (const token of [seed.influencerToken, seed.ownerToken]) {
      const res = await request(ctx.http())
        .post(`/v1/admin/coverages/${coverageId}/metrics`)
        .set({ Authorization: `Bearer ${token}` })
        .send({ views: 1 });
      expect(res.status).toBe(403);
    }
  });
});
