import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';

/**
 * The two facts the invitation screen has to know before its first render: whether the campaign pays money, and
 * whether the invitation can still be answered.
 *
 * Both were invisible in the payload. `offerNet` is null on an in-kind campaign and null again on a cash campaign with
 * no offer, so the app drew a price field and «إرسال طلب السعر» on a gift; and nothing said the invitation had expired,
 * so it drew accept and decline on rows the server refuses with `INVITATION_EXPIRED`. A control that can only produce
 * a refusal must not be drawn - so the server says which state it is in, by name.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

/** An invitation written straight to the table, so the campaign's kind and the row's clock are the only variables. */
async function invitation(campaignId: string, expiresAt: Date) {
  const [row] = await ctx.db
    .insert(schema.invitations)
    .values({
      campaignId,
      influencerId: seed.influencerProfileId,
      branchId: seed.branchIds[0],
      status: 'PENDING',
      offerNet: null,
      offerSource: 'NONE',
      expiresAt,
    })
    .returning();
  return row;
}

const VOUCHER_TERMS = { name: 'قسيمة بقيمة ٢٠٠', description: 'قسيمة شراء من الفرع', value: 200 };

async function campaign(
  name: string,
  compensation: 'CASH' | 'GIFT' | 'VOUCHER',
  voucher?: { name: string; description: string; value: number },
) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      compensation,
      ...(compensation === 'CASH' ? { budget: 50_000, paymentModel: 'CAMPAIGN_TOTAL' } : {}),
      ...(voucher ? { voucherName: voucher.name, voucherDescription: voucher.description, voucherValue: voucher.value } : {}),
      landingUrl: 'https://example.com/landing',
      branchIds: [seed.branchIds[0]],
    });
  expect(created.status).toBe(201);
  for (const status of ['AWAITING_APPROVAL', 'COLLECTING_RESPONSES']) {
    const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${created.body.id}/status`).set(brand()).send({ status });
    expect(moved.status).toBe(201);
  }
  return created.body.id as string;
}

/**
 * Send the invitation through the brand route rather than writing the row, because the voucher's terms are copied
 * onto the invitation at send. A row written straight to the table would prove nothing about that copy.
 */
async function send(campaignId: string) {
  const sent = await request(ctx.http())
    .post(`/v1/brand/campaigns/${campaignId}/invitations`)
    .set(brand())
    .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
  expect(sent.status).toBe(201);
  return sent.body.invitations[0].id as string;
}

const detail = (id: string) =>
  request(ctx.http()).get(`/v1/influencer/invitations/${id}`).set({ Authorization: `Bearer ${seed.influencerToken}` });

const open = () => new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);

describe('what the invitation asks of her', () => {
  it('names a cash campaign CASH, even with no offer on the row', async () => {
    const id = await campaign('حملة بمبلغ', 'CASH');
    const row = await invitation(id, open());

    const read = await detail(row.id);
    expect(read.status).toBe(200);
    expect(read.body.compensationKind).toBe('CASH');
    // The very shape that used to be ambiguous: no offer, and still a cash campaign.
    expect(read.body.offerNet).toBeNull();
  });

  it('names an in-kind campaign GIFT, so the screen can drop the price field', async () => {
    const id = await campaign('حملة هدية', 'GIFT');
    const row = await invitation(id, open());

    const read = await detail(row.id);
    expect(read.status).toBe(200);
    expect(read.body.compensationKind).toBe('GIFT');
    expect(read.body.offerNet).toBeNull();
    // A gift has no terms to draw, and an empty object would make the screen print a blank voucher.
    expect(read.body.voucher).toBeNull();
  });

  it('carries the kind on the list row too', async () => {
    const id = await campaign('حملة هدية في القائمة', 'GIFT');
    await invitation(id, open());

    const list = await request(ctx.http()).get('/v1/influencer/invitations').set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(list.status).toBe(200);
    const giftRow = (list.body as { campaignId: string; compensationKind: string }[]).find((r) => r.campaignId === id);
    expect(giftRow?.compensationKind).toBe('GIFT');
  });

  /**
   * The hole the create lane found: the campaign form writes VOUCHER and the invitation said only "in kind", so an
   * influencer was invited to a voucher campaign and told nothing about the voucher. The kind was not merely missing
   * from the payload - this shape refused it, so the read failed rather than answering wrongly.
   */
  it('names a voucher campaign VOUCHER and carries the terms she is offered', async () => {
    const id = await campaign('حملة قسيمة', 'VOUCHER', VOUCHER_TERMS);
    const invitationId = await send(id);

    const read = await detail(invitationId);
    expect(read.status).toBe(200);
    expect(read.body.compensationKind).toBe('VOUCHER');
    expect(read.body.voucher).toEqual(VOUCHER_TERMS);
    // Still in kind: no price to ask for.
    expect(read.body.offerNet).toBeNull();
  });

  it('names a voucher campaign VOUCHER on the list row too, so the card is not refused', async () => {
    const id = await campaign('حملة قسيمة في القائمة', 'VOUCHER', VOUCHER_TERMS);
    await send(id);

    const list = await request(ctx.http()).get('/v1/influencer/invitations').set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(list.status).toBe(200);
    const voucherRow = (list.body as { campaignId: string; compensationKind: string }[]).find((r) => r.campaignId === id);
    expect(voucherRow?.compensationKind).toBe('VOUCHER');
  });

  /**
   * The terms are what she agreed to receive, so an accepted invitation keeps answering what it said on the day -
   * not what the brand says today. The rewrite goes straight to the table because the edit route only accepts a
   * DRAFT campaign; the read must not care how the campaign got changed underneath it.
   */
  it('keeps the terms she accepted when the campaign is rewritten afterwards', async () => {
    const id = await campaign('حملة قسيمة معدلة', 'VOUCHER', VOUCHER_TERMS);
    const invitationId = await send(id);

    const accepted = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/accept`)
      .set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(accepted.status).toBe(201);

    await ctx.db
      .update(schema.campaigns)
      .set({ voucherName: 'قسيمة أخرى', voucherValue: 50, voucherDescription: 'وصف آخر' })
      .where(eq(schema.campaigns.id, id));

    const read = await detail(invitationId);
    expect(read.status).toBe(200);
    expect(read.body.compensationKind).toBe('VOUCHER');
    expect(read.body.voucher).toEqual(VOUCHER_TERMS);
  });

  it('answers a voucher campaign with no terms as null, never an empty object', async () => {
    const id = await campaign('حملة قسيمة بلا شروط', 'VOUCHER');
    const invitationId = await send(id);

    const read = await detail(invitationId);
    expect(read.status).toBe(200);
    expect(read.body.compensationKind).toBe('VOUCHER');
    expect(read.body.voucher).toBeNull();
  });
});

describe('whether it can still be answered', () => {
  it('says an invitation has closed by its own expiry, and names the clock', async () => {
    const id = await campaign('حملة منتهية', 'CASH');
    const row = await invitation(id, new Date(Date.now() - 60_000));

    const read = await detail(row.id);
    expect(read.status).toBe(200);
    expect(read.body.closedByExpiry).toBe(true);
    expect(read.body.closedReason).toBe('expiry');
  });

  it('says an open invitation is open, rather than leaving the field off', async () => {
    const id = await campaign('حملة مفتوحة', 'CASH');
    const row = await invitation(id, open());

    const read = await detail(row.id);
    expect(read.body.closedByExpiry).toBe(false);
    expect(read.body.closedReason).toBeNull();
  });
});
