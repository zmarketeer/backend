import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The journal page must carry the counts its own unread total is computed from.
 *
 * The portal's chips draw `counts.byCategory`; when that object is missing they print no numbers at all.
 * So this pins the wire shape rather than the service: a response without `counts` is the defect, and a
 * response with it means the numbers are there for any surface that reads the documented field.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let userId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  const [owner] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  userId = owner.id;
  await ctx.db.insert(schema.notifications).values([
    { userId, category: 'campaigns', title: 'حملة جديدة', body: 'واحدة', subjectType: 'campaign', status: 'none', icon: 'campaign', actionLabel: 'فتح الحملة', actionKind: 'primary', actionTarget: '/campaigns' },
    { userId, category: 'campaigns', title: 'حملة تانية', body: 'اتنين', subjectType: 'campaign', status: 'none', icon: 'campaign', actionLabel: 'فتح الحملة', actionKind: 'primary', actionTarget: '/campaigns', readAt: new Date() },
    { userId, category: 'coverages', title: 'تغطية', body: 'تلاتة', subjectType: 'coverage', status: 'none', icon: 'image', actionLabel: 'مراجعة التغطية', actionKind: 'primary', actionTarget: '/coverages' },
  ]);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('GET /v1/notifications', () => {
  it('returns the per-category counts beside the unread total', async () => {
    const res = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status).toBe(200);
    // The field itself, because its absence is what leaves the chips bare.
    expect(res.body).toHaveProperty('counts');
    expect(res.body.counts).toMatchObject({ total: 3, unread: 2, byCategory: { campaigns: 2, coverages: 1 } });
    // And the number the header prints is the one computed from those counts, not a second figure.
    expect(res.body.unread).toBe(res.body.counts.unread);
  });

  it('keeps the counts while a category filter narrows the rows', async () => {
    const res = await request(ctx.http()).get('/v1/notifications?category=coverages').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(1);
    // The chips stay a menu of everything in the period, which is why they are not filtered by category.
    expect(res.body.counts.byCategory).toEqual({ campaigns: 2, coverages: 1 });
  });
});
