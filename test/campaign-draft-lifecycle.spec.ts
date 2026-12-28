import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';
import { missingBeforeSubmit, type ReadinessFacts } from '../src/modules/campaigns/campaign-readiness.js';

/**
 * The campaign draft's life: created with a name, filled in through the wizard, submitted once.
 *
 * Three things are held here, and each of them was a way the product could lie to a brand: a draft that
 * could not be created without fields the wizard had not asked for yet, a money step that saved nothing,
 * and a submit that either went out incomplete or refused one missing field at a time.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const create = (body: Record<string, unknown>) => request(ctx.http()).post('/v1/brand/campaigns').set(brand()).send(body);
const patch = (id: string, body: Record<string, unknown>) =>
  request(ctx.http()).patch(`/v1/brand/campaigns/${id}`).set(brand()).send(body);
const submit = (id: string) =>
  request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], status: 'COLLECTING_RESPONSES' });

const facts = (overrides: Partial<ReadinessFacts> = {}): ReadinessFacts => ({
  name: 'حملة',
  startsOn: '2026-12-20',
  endsOn: '2026-12-30',
  branchCount: 1,
  compensation: 'CASH',
  paymentModel: 'CAMPAIGN_TOTAL',
  budget: 5000,
  amountPerInfluencer: null,
  ...overrides,
});

describe('what a campaign still needs before it is submitted', () => {
  it('needs nothing when every screen has been filled in', () => {
    expect(missingBeforeSubmit(facts())).toEqual([]);
  });

  it('names every gap at once, in the order the wizard asks for them', () => {
    const missing = missingBeforeSubmit(
      facts({ name: '   ', startsOn: null, endsOn: null, branchCount: 0, budget: null, paymentModel: null }),
    );

    expect(missing.map((item) => item.code)).toEqual(['NAME', 'PERIOD', 'BRANCH', 'BUDGET']);
    // The words the screens print, not the column names: the wizard shows these without a mapping layer.
    expect(missing.map((item) => item.message)).toEqual([
      'الحملة بلا اسم: اكتب اسمًا لها',
      'الحملة بلا مدة: تحتاج تاريخ بداية وتاريخ نهاية',
      'الحملة بلا فرع: اختر فرعًا واحدًا على الأقل',
      'الحملة بلا ميزانية: اكتب مبلغًا أو اختر هدية',
    ]);
  });

  it('asks a gift campaign for no money, and a per-influencer one for its amount', () => {
    expect(missingBeforeSubmit(facts({ compensation: 'GIFT', paymentModel: 'PER_INFLUENCER', budget: null }))).toEqual([]);
    expect(missingBeforeSubmit(facts({ paymentModel: 'PER_INFLUENCER', budget: null, amountPerInfluencer: null })).map((m) => m.code)).toEqual([
      'AMOUNT_PER_INFLUENCER',
    ]);
    expect(missingBeforeSubmit(facts({ paymentModel: 'PER_INFLUENCER', budget: null, amountPerInfluencer: 900 }))).toEqual([]);
  });

  it('treats a budget of zero as a budget the brand chose', () => {
    expect(missingBeforeSubmit(facts({ budget: 0 }))).toEqual([]);
  });
});

describe('a draft the wizard fills in', () => {
  it('is created with a name alone and stays a draft', async () => {
    const created = await create({ name: 'حملة بلا عنوان' });

    expect(created.status).toBe(201);
    expect(created.body.status).toBe('DRAFT');
    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(row.startsOn).toBeNull();
    expect(row.endsOn).toBeNull();
  });

  it('saves the money step, and clears it when the brand removes it', async () => {
    const created = await create({ name: 'حملة' });

    const saved = await patch(created.body.id, { budget: 42000, compensation: 'CASH' });
    expect(saved.status).toBe(200);
    const [withMoney] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(withMoney.budget).toBe(42000);
    expect(withMoney.paymentModel).toBe('CAMPAIGN_TOTAL');

    // Clearing is an explicit null, and it takes the model with it: a model with no amount is a decision
    // nobody made, and a page that reads one back would show money the brand deleted.
    const cleared = await patch(created.body.id, { budget: null });
    expect(cleared.status).toBe(200);
    const [afterClear] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(afterClear.budget).toBeNull();
    expect(afterClear.paymentModel).toBeNull();
  });

  it('replaces the campaign types and the gift rather than piling them up', async () => {
    const created = await create({ name: 'حملة', types: ['BRANCH_VISIT'] });

    const withGift = await patch(created.body.id, { types: ['POST_SHARE'], gift: { giftName: 'شنطة', quantity: 1 } });
    expect(withGift.status).toBe(200);
    const second = await patch(created.body.id, { types: ['POST_SHARE'] });

    expect(second.status).toBe(200);
    const types = await ctx.db.select().from(schema.campaignTypes).where(eq(schema.campaignTypes.campaignId, created.body.id));
    expect(types.map((row) => row.type)).toEqual(['POST_SHARE']);
    const gifts = await ctx.db.select().from(schema.campaignGifts).where(eq(schema.campaignGifts.campaignId, created.body.id));
    expect(gifts).toHaveLength(1);
  });

  it('refuses a submit that is missing pieces, and says which ones', async () => {
    const created = await create({ name: 'حملة' });

    const refused = await submit(created.body.id);

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('CAMPAIGN_NOT_READY');
    expect(refused.body.missing.map((item: { code: string }) => item.code)).toEqual(['PERIOD', 'BUDGET']);
  });

  it('submits once the period and the money are there', async () => {
    const created = await create({ name: 'حملة', budget: 50000 });
    await patch(created.body.id, { startsOn: dayFrom(2), endsOn: dayFrom(20) });

    const submitted = await submit(created.body.id);

    expect(submitted.status).toBe(201);
    expect(submitted.body.status).toBe('COLLECTING_RESPONSES');
  });
});
