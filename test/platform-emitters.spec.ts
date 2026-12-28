import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { renderBody } from '../src/modules/notifications/journal.js';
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


/**
 * No row leaves the API with a template in it. The emitters store a sentence and its values
 * separately, and the API renders the sentence once so the console, the portal and the app cannot
 * each fill it in differently, or forget to.
 */
function expectRenderedBodies(rows: { body: string }[]) {
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row.body).not.toMatch(/[{}]/);
}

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
    const rows = feed.body.rows as { category: string; body: string; subject: { entityId: string | null } }[];
    expect(rows.some((r) => r.category === 'system' && r.subject.entityId === target.id)).toBe(true);
    expectRenderedBodies(rows.filter((r) => r.category === 'system'));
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
    const rows = feed.body.rows as { category: string; body: string; subject: { entityId: string | null } }[];
    expect(rows.some((r) => r.category === 'verification_licences' && r.subject.entityId === target.id)).toBe(true);
    expectRenderedBodies(rows.filter((r) => r.category === 'verification_licences'));
  });

  it('marks a licence under review as pending, and leaves a decided row bare', async () => {
    // The reference chips a licence awaiting review with قيد المراجعة, and a neutral chip needs a
    // status of its own: requires_action would say the reader owes something, and `none` draws nothing
    // at all, which is what made the pending row invisible.
    const [target] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .limit(1);

    const rowsFor = async () => {
      const feed = await request(ctx.http())
        .get('/v1/admin/notifications')
        .query({ categories: 'verification_licences' })
        .set(admin());
      expect(feed.status).toBe(200);
      return (feed.body.rows as { status: string; statusLabel: string | null; body: string; subject: { entityId: string | null } }[])
        .filter((r) => r.subject.entityId === target.id);
    };

    // The same profile, decided first: a verified licence is news and nothing else, so it stays bare.
    const verified = await request(ctx.http())
      .patch(`/v1/admin/influencers/${target.id}`)
      .set(admin())
      .send({ licenseStatus: 'VERIFIED' });
    expect(verified.status).toBeLessThan(300);
    const decided = (await rowsFor()).find((r) => r.statusLabel === 'موثّق');
    expect(decided).toBeTruthy();
    expect(decided!.status).toBe('none');

    const patched = await request(ctx.http())
      .patch(`/v1/admin/influencers/${target.id}`)
      .set(admin())
      .send({ licenseStatus: 'PENDING' });
    expect(patched.status).toBeLessThan(300);

    const underReview = (await rowsFor()).find((r) => r.statusLabel === 'قيد المراجعة');
    expect(underReview).toBeTruthy();
    expect(underReview!.status).toBe('pending');
    expect(underReview!.body).not.toMatch(/[{}]/);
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
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة الإيصال', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    const campaignId = created.body.id as string;
    await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
    // The cost is what the influencers agreed, so a campaign with nothing agreed has nothing to pay and
    // the receipt is refused. This spec is about the journal rows a payment writes, so it pays for a real
    // agreement rather than an empty campaign.
    const [influencer] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.isVisible, true))
      .limit(1);
    await ctx.db.insert(schema.invitations).values({ campaignId, influencerId: influencer.id, status: 'COMPLETED', offerNet: 50000 });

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
      ).body.rows as { body: string; subject: { entityId: string | null } }[];

    const submittedRows = await asAdmin();
    expect(submittedRows.some((r) => r.subject.entityId === paymentId)).toBe(true);
    expectRenderedBodies(submittedRows);

    // The approval requires that someone recorded checking the transfer landed, so the check comes first.
    // Without it the platform decision is refused, which is the rule this flow was built around.
    const checked = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/verify`).set(admin()).send({});
    expect(checked.status).toBeLessThan(300);
    const decided = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({ note: 'وصل التحويل' });
    expect(decided.status).toBeLessThan(300);
    // The decision is the platform's own act, so it is a second row on the same payment.
    const decidedRows = await asAdmin();
    expect(decidedRows.filter((r) => r.subject.entityId === paymentId).length).toBeGreaterThan(1);
    expectRenderedBodies(decidedRows);
  });

  it('renders the values in place and leaves an unknown placeholder visible', () => {
    expect(renderBody('الملف {influencer}: {label}.', { influencer: 'نور', label: 'منتهي' })).toBe('الملف نور: منتهي.');
    expect(renderBody('حملة {campaign} بميزانية {amount}', { campaign: 'القهوة', amount: 90000 })).toBe('حملة القهوة بميزانية 90000');
    expect(renderBody('بلا متغيرات', {})).toBe('بلا متغيرات');
    // A value nobody supplied stays in braces, so a forgotten parameter is visible rather than silent.
    expect(renderBody('الملف {influencer}', {})).toBe('الملف {influencer}');
  });
});
