import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { expectWireMatches, wireDiff } from './wire-shape.js';
import {
  adminInfluencerDetailSchema,
  influencerCardSchema,
  influencerDetailSchema,
  myProfileSchema,
} from '../src/modules/influencers/influencers.controller.js';
import { adminInfluencerListRow } from '../src/modules/platform/admin-influencers.controller.js';

/**
 * The harness, before it is pointed at a route: what it reports when the two sides disagree.
 *
 * Worth pinning on its own, because the whole value of a checker is that it is not a no-op. A comparison that
 * silently walked nothing would report every route clean and read exactly like a clean board.
 */
describe('what the wire-shape comparison reports', () => {
  it('names a field that was sent and not declared', () => {
    const schema = z.object({ a: z.string() });
    const diff = wireDiff(schema, { a: 'x', religion: 'مسلمة' });
    expect(diff.undeclared).toEqual(['.religion']);
    expect(diff.unsent).toEqual([]);
  });

  it('names a field that was declared and not sent', () => {
    const diff = wireDiff(z.object({ a: z.string(), b: z.number() }), { a: 'x' });
    expect(diff.unsent).toEqual(['.b']);
  });

  it('walks nested objects and arrays, and reports the path', () => {
    const schema = z.object({ row: z.object({ id: z.string() }), rows: z.array(z.object({ id: z.string() })) });
    const diff = wireDiff(schema, { row: { id: 'a', secret: 1 }, rows: [{ id: 'b', leaked: true }] });
    expect(diff.undeclared).toEqual(['.row.secret', '.rows[].leaked']);
  });

  it('treats null and absent the same, and does not invent a shape it cannot walk', () => {
    const schema = z.object({ a: z.string().nullable(), b: z.record(z.string(), z.unknown()) });
    expect(wireDiff(schema, { a: null, b: { anything: 1 } }).undeclared).toEqual([]);
    expect(wireDiff(schema, { a: 'x', b: {} }).unsent).toEqual([]);
  });

  it('fails with every disagreement in one message, not the first', () => {
    expect(() => expectWireMatches(z.object({ a: z.string() }), { a: 'x', one: 1, two: 2 }, 'the row')).toThrow(
      /sent but undeclared: \.one[\s\S]*sent but undeclared: \.two/,
    );
  });
});

/**
 * The harness pointed at the influencer and brand profile reads - the four surfaces where a row is spread into a
 * response, which is the mechanism that let `religion` travel to brands for sixteen days while the document said
 * it did not.
 *
 * These are the highest-risk reads because they carry a person's own answers. The rest of the API is not covered
 * here yet; widening it is wiring more routes, not a new mechanism.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => headers(seed.adminToken, seed.brandId);
const her = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the profile reads send exactly what they declare', () => {
  it('brand profile detail', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expectWireMatches(influencerDetailSchema, res.body, 'GET /v1/brand/influencers/:id');
  });

  it('brand discovery row', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(brand())
      .send({ filters: [], page: 1, pageSize: 5 });
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    const row = (res.body.items as unknown[])[0];
    expect(row, 'the seeded context must have at least one discoverable influencer').toBeDefined();
    expectWireMatches(influencerCardSchema, row, 'POST /v1/brand/influencers/search items[]');
  });

  it('her own profile, read and written', async () => {
    const read = await request(ctx.http()).get('/v1/influencer/me').set(her());
    expect(read.status).toBe(200);
    expectWireMatches(myProfileSchema, read.body, 'GET /v1/influencer/me');

    const saved = await request(ctx.http()).patch('/v1/influencer/me').set(her()).send({ profession: 'صيدلانية' });
    expect(saved.status).toBe(200);
    expectWireMatches(myProfileSchema, saved.body, 'PATCH /v1/influencer/me');
  });

  it('the platform admin reads of the same profile', async () => {
    // Two admin reads, two different documents, and both are checked: the review pane row, and the detail read
    // that is allowed to keep what the advertiser read withholds.
    const row = await request(ctx.http()).get(`/v1/admin/influencers/${seed.influencerProfileId}`).set(admin());
    expect(row.status, String(row.text).slice(0, 300)).toBe(200);
    // The directory row plus the follower band: the schema the route declares, which is the one the document publishes
    // for it, so the check is against what the route promises rather than against its neighbour's shape.
    expectWireMatches(adminInfluencerListRow, row.body, 'GET /v1/admin/influencers/:id');

    const detail = await request(ctx.http())
      .get(`/v1/admin/influencers/${seed.influencerProfileId}/detail`)
      .set(admin());
    expect(detail.status, String(detail.text).slice(0, 300)).toBe(200);
    expectWireMatches(adminInfluencerDetailSchema, detail.body, 'GET /v1/admin/influencers/:id/detail');
  });
});
