import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe("the platform's own decisions reach its journal", () => {
  it('an approval writes a system row the console can read back', async () => {
    // How many rows exist before anything happens in this test. The seed's own notification writes are
    // the reason this is a count rather than an assumption.
    const [before] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.notifications);
    console.log('notification rows after seed:', before.n);

    const [pending] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.approvalStatus, 'PENDING'))
      .limit(1);
    const target =
      pending ??
      (
        await ctx.db
          .update(schema.influencers)
          .set({ approvalStatus: 'PENDING' })
          .returning({ id: schema.influencers.id })
      )[0];

    const approved = await request(ctx.http()).post(`/v1/admin/influencers/${target.id}/approve`).set(admin());
    expect(approved.status).toBeLessThan(300);

    const feed = await request(ctx.http()).get('/v1/admin/notifications').query({ categories: 'system' }).set(admin());
    expect(feed.status).toBe(200);
    const rows = feed.body.rows as { category: string; subject: { entityId: string | null } }[];
    expect(rows.some((r) => r.category === 'system' && r.subject.entityId === target.id)).toBe(true);
  });

  it('a licence change writes a verification row the console can read back', async () => {
    const [target] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .limit(1);

    const patched = await request(ctx.http())
      .patch(`/v1/admin/influencers/${target.id}`)
      .set(admin())
      .send({ licenseStatus: 'VERIFIED' });
    expect(patched.status).toBeLessThan(300);

    const feed = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ categories: 'verification_licences' })
      .set(admin());
    expect(feed.status).toBe(200);
    const rows = feed.body.rows as { category: string; subject: { entityId: string | null } }[];
    expect(rows.some((r) => r.category === 'verification_licences' && r.subject.entityId === target.id)).toBe(true);
  });
});
