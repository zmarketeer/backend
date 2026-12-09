import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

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

  it('a receipt and the platform decision write payments rows the console can read back', async () => {
    await ctx.app.get(SettingsService).set('billing', {
      feeRateBp: 1000,
      bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' },
    });
    const brand = () => headers(seed.ownerToken, seed.brandId);
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ name: 'حملة الإيصال', startsOn: '2026-12-10', endsOn: '2026-12-31', budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    const campaignId = created.body.id as string;
    await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });

    const submitted = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/proof.pdf' });
    expect(submitted.status).toBeLessThan(300);
    const paymentId = submitted.body.id as string;

    const asAdmin = async () =>
      (
        await request(ctx.http())
          .get('/v1/admin/notifications')
          .query({ categories: 'payments' })
          .set(admin())
      ).body.rows as { subject: { entityId: string | null } }[];

    expect((await asAdmin()).some((r) => r.subject.entityId === paymentId)).toBe(true);

    const decided = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({ note: 'وصل التحويل' });
    expect(decided.status).toBeLessThan(300);
    // The decision is the platform's own act, so it is a second row on the same payment.
    expect((await asAdmin()).filter((r) => r.subject.entityId === paymentId).length).toBeGreaterThan(1);
  });
});
