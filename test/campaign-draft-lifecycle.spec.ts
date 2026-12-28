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
 *
 * One of those turned around: what the campaign asks for is now part of creating it, because a campaign
 * that names no work cannot be briefed, priced against a deliverable or disputed later. So the draft is
 * still created before its period and its money, and it is no longer created before its deliverable. The
 * case that used to hold "a name alone is enough" now holds the refusal, and names the field it names.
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
// Every other case in this file is about the money step, the types or the readiness list, so its draft is
// created with the one thing creating a campaign now requires and none of them are about.
const createDraft = (body: Record<string, unknown> = {}) =>
  create({ deliverables: [{ key: 'post', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }], ...body });
const patch = (id: string, body: Record<string, unknown>) =>
  request(ctx.http()).patch(`/v1/brand/campaigns/${id}`).set(brand()).send(body);
const submit = (id: string) =>
  request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });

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
  it('refuses a draft that names no deliverable, and says which field it wants', async () => {
    // The one field creating a campaign cannot be given later: an invitation copies what the campaign asks
    // for at the moment it is sent, so a campaign created without it sends invitations that tell her,
    // truthfully and uselessly, that no requirements were recorded.
    const created = await create({ name: 'حملة بلا عنوان' });

    expect(created.status).toBe(400);
    expect(created.body.message).toBe('Validation failed');
    expect(created.body.issues.map((issue: { path: string[] }) => issue.path.join('.'))).toContain('deliverables');

    // A missing field and an empty list are two different refusals, and each carries its own words. Zod says
    // "expected array, received undefined" for the first and the schema's own sentence for the second; asserting
    // one message for both would be asserting something neither of them says.
    const empty = await create({ name: 'حملة بلا عنوان', deliverables: [] });
    expect(empty.status).toBe(400);
    expect(empty.body.issues.map((issue: { path: string[] }) => issue.path.join('.'))).toContain('deliverables');
    expect(JSON.stringify(empty.body.issues)).toContain('A campaign has to name at least one deliverable');
  });

  it('creates the draft with a name and a deliverable, and still lets the period wait', async () => {
    const created = await createDraft({ name: 'حملة بلا عنوان' });

    expect(created.status).toBe(201);
    expect(created.body.status).toBe('DRAFT');
    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(row.startsOn).toBeNull();
    expect(row.endsOn).toBeNull();
    expect(row.deliverables).toHaveLength(1);
  });

  it('saves the money step, and clears it when the brand removes it', async () => {
    const created = await createDraft({ name: 'حملة' });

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
    const created = await createDraft({ name: 'حملة', types: ['BRANCH_VISIT'] });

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
    const created = await createDraft({ name: 'حملة' });

    const refused = await submit(created.body.id);

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('CAMPAIGN_NOT_READY');
    expect(refused.body.missing.map((item: { code: string }) => item.code)).toEqual(['PERIOD', 'BUDGET']);
  });

  it('submits once the period and the money are there', async () => {
    const created = await createDraft({ name: 'حملة', budget: 50000 });
    await patch(created.body.id, { startsOn: dayFrom(2), endsOn: dayFrom(20) });

    const submitted = await submit(created.body.id);

    expect(submitted.status).toBe(201);
    expect(submitted.body.status).toBe('COLLECTING_RESPONSES');
  });
});
