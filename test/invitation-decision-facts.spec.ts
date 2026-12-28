import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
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

async function campaign(name: string, compensation: 'CASH' | 'GIFT') {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      compensation,
      ...(compensation === 'CASH' ? { budget: 50_000, paymentModel: 'CAMPAIGN_TOTAL' } : {}),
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
  });

  it('carries the kind on the list row too', async () => {
    const id = await campaign('حملة هدية في القائمة', 'GIFT');
    await invitation(id, open());

    const list = await request(ctx.http()).get('/v1/influencer/invitations').set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(list.status).toBe(200);
    const giftRow = (list.body as { campaignId: string; compensationKind: string }[]).find((r) => r.campaignId === id);
    expect(giftRow?.compensationKind).toBe('GIFT');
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
