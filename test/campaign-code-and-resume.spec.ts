import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, dayFrom, headers, type TestCtx } from './helpers.js';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';

/**
 * Two decisions that are the platform's rather than a brand's, and the two behaviours they buy.
 *
 * The code: the frame draws «#CMP-2048». It is stored and counted, not derived from the id - a derivation changes the
 * day the shortening rule does, and a code somebody already quoted has to keep meaning the same campaign. Two
 * campaigns created in the same instant are answered by the unique constraint, which is what a constraint is for.
 *
 * The resume: `PAUSED -> ACTIVE` is in the state machine, and `assertStartNotPassed` refused it for every campaign
 * that had begun - which is every campaign anyone would pause. A resume is a continuation, not a launch, so the
 * start check now speaks only for a first transition to ACTIVE.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
const brand = () => headers(seed.ownerToken, seed.brandId);
const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

describe('the campaign code', () => {
  it('is a stored number with a prefix, and no two campaigns share one', async () => {
    const stored = await ctx.db.select({ id: schema.campaigns.id, code: schema.campaigns.code }).from(schema.campaigns);
    expect(stored.length).toBeGreaterThan(1);
    for (const row of stored) expect(row.code).toMatch(/^CMP-\d+$/);
    // The uniqueness constraint, seen from the rows: a counter plus a constraint, not a counter plus a hope.
    expect(new Set(stored.map((row) => row.code)).size).toBe(stored.length);
  });

  it('is carried by the detail read and by the list, and they agree', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name: `حملة الكود ${Math.random().toString(36).slice(2, 6)}`,
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        compensation: 'CASH',
        budget: 20_000,
        paymentModel: 'CAMPAIGN_TOTAL',
        landingUrl: 'https://example.com/landing',
        branchIds: [seed.branchIds[0]],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;

    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.code).toMatch(/^CMP-\d+$/);
    // The value is the column's, not something the read recomputes: a code that changed between two reads would be a
    // code nobody could quote.
    const [stored] = await ctx.db.select({ code: schema.campaigns.code }).from(schema.campaigns).where(eq(schema.campaigns.id, id));
    expect(detail.body.code).toBe(stored.code);
    expect(created.body.code).toBe(stored.code);

    const list = await request(ctx.http()).get('/v1/brand/campaigns').set(brand());
    expect(list.status, JSON.stringify(list.body).slice(0, 300)).toBe(200);
    const items = (list.body.items ?? list.body) as { id: string; code: string }[];
    const row = items.find((item) => item.id === id);
    // Two screens, one column: the card and its detail cannot print different codes.
    expect(row?.code).toBe(detail.body.code);
  });
});

describe('resuming a paused campaign', () => {
  /** A campaign that has been paid, gone live, and then paused: the state anyone would want to resume from. */
  async function pausedAndStarted() {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name: `حملة الإيقاف ${Math.random().toString(36).slice(2, 6)}`,
        // Live first, because a campaign that never ran cannot be launched into the past either. The start moves
        // behind us afterwards, which is what makes the resume interesting: the check has to be got past.
        startsOn: dayFrom(1),
        endsOn: dayFrom(20),
        compensation: 'CASH',
        budget: 30_000,
        paymentModel: 'CAMPAIGN_TOTAL',
        landingUrl: 'https://example.com/landing',
        branchIds: [seed.branchIds[0]],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;
    for (const status of ['AWAITING_APPROVAL', 'COLLECTING_RESPONSES', 'AWAITING_PAYMENT']) {
      const moved = await request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(asAdmin()).send({ status });
      expect(moved.status, `${status}: ${JSON.stringify(moved.body)}`).toBe(201);
    }
    // The platform's override is the shortest path to a live campaign that has already begun.
    const live = await request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(asAdmin()).send({ status: 'ACTIVE' });
    expect(live.status, JSON.stringify(live.body)).toBe(201);
    const paused = await request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(asAdmin()).send({ status: 'PAUSED' });
    expect(paused.status, JSON.stringify(paused.body)).toBe(201);
    // The campaign has since begun. Written straight to the row because the API refuses to move a start day, which
    // is the right refusal and would make this state unreachable through the routes.
    await ctx.db.execute(sql`update campaigns set starts_on = current_date - 1 where id = ${id}::uuid`);
    return id;
  }

  it('is allowed once the campaign has begun, because continuing is not launching', async () => {
    const id = await pausedAndStarted();
    const resumed = await request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(asAdmin()).send({ status: 'ACTIVE' });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(201);
    expect(resumed.body.status).toBe('ACTIVE');
  });

  it('still refuses a first launch whose start day has passed', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name: `حملة متأخرة ${Math.random().toString(36).slice(2, 6)}`,
        startsOn: dayFrom(-3),
        endsOn: dayFrom(20),
        compensation: 'CASH',
        budget: 30_000,
        paymentModel: 'CAMPAIGN_TOTAL',
        landingUrl: 'https://example.com/landing',
        branchIds: [seed.branchIds[0]],
      });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    for (const status of ['AWAITING_APPROVAL', 'COLLECTING_RESPONSES', 'AWAITING_PAYMENT']) {
      await request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(asAdmin()).send({ status });
    }
    const live = await request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(asAdmin()).send({ status: 'ACTIVE' });
    // The check the exemption had to leave alone: a campaign that never ran cannot be launched into the past.
    expect(live.status).toBe(400);
    expect(live.body.code).toBe('CAMPAIGN_START_HAS_PASSED');
  });
});
