import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { buildDocument } from '../src/bootstrap.js';
import type { InvitationDeliverable } from '../src/db/schema/core.js';

/**
 * What the campaign asked her for, on the influencer's own reads.
 *
 * The app could show what she delivered and how it was reviewed, but not what was asked: the campaign's
 * deliverables were modelled (authored on the campaign, copied onto each invitation when it was sent) and simply
 * never projected onto the two reads she uses. So the screen had to say the ask had not reached the app.
 *
 * The ask is read from the invitation, not from the campaign: the invitation is what she was sent, and a campaign
 * edited afterwards must not rewrite what she agreed to. A null is a real state - an invitation sent before the
 * campaign carried deliverables - and it is not an empty list, which would say the campaign asked for nothing.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

const asInfluencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

const ASK: InvitationDeliverable[] = [
  { key: 'INSTAGRAM:REEL', platform: 'INSTAGRAM', format: 'REEL', quantity: 1 },
  { key: 'INSTAGRAM:STORY', platform: 'INSTAGRAM', format: 'STORY', quantity: 3 },
  { key: 'TIKTOK:VIDEO', platform: 'TIKTOK', format: 'VIDEO', quantity: 2 },
];

/** A live campaign for the seeded brand, with one invitation to the seeded influencer carrying the given ask. */
async function invitationWith(ask: InvitationDeliverable[] | null) {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `حملة المخرجات ${Math.random().toString(36).slice(2, 8)}`,
      status: 'ACTIVE',
      currency: 'EGP',
      budget: 20_000,
      startsOn: '2026-12-01',
      endsOn: '2027-01-31',
      // The campaign keeps its own copy: the ask is authored here and copied onto the invitation below, which is
      // exactly the difference the read has to respect.
      deliverables: ASK,
    })
    .returning({ id: schema.campaigns.id });
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({
      campaignId: campaign.id,
      influencerId: seed.influencerProfileId,
      status: 'PENDING',
      offerNet: 5_000,
      deliverables: ask,
    })
    .returning({ id: schema.invitations.id });
  return { campaignId: campaign.id, invitationId: invitation.id };
}

describe('the influencer reads carry what the campaign asked for', () => {
  it('sends the ask on the invitation list, per platform and per format with its count', async () => {
    const { invitationId } = await invitationWith(ASK);
    const res = await request(ctx.http()).get('/v1/influencer/invitations').set(asInfluencer());
    expect(res.status).toBe(200);
    const row = (res.body as any[]).find((r) => r.id === invitationId);
    expect(row).toBeTruthy();
    expect(row.deliverables).toEqual(ASK);
    // Per format, not a total: three Stories is one row with quantity 3, and a Reel is another with 1.
    expect(row.deliverables.find((d: any) => d.format === 'STORY').quantity).toBe(3);
  });

  it('sends the same ask on the detail, where she decides', async () => {
    const { invitationId } = await invitationWith(ASK);
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}`).set(asInfluencer());
    expect(res.status).toBe(200);
    expect(res.body.deliverables).toEqual(ASK);
  });

  it('says null when the invitation records no ask, and never an empty list', async () => {
    const { invitationId } = await invitationWith(null);
    const detail = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}`).set(asInfluencer());
    expect(detail.status).toBe(200);
    expect(detail.body.deliverables).toBeNull();
    const list = await request(ctx.http()).get('/v1/influencer/invitations').set(asInfluencer());
    expect((list.body as any[]).find((r) => r.id === invitationId).deliverables).toBeNull();
  });

  it('reads the invitation\'s ask, not a later edit to the campaign', async () => {
    const { campaignId, invitationId } = await invitationWith([{ key: 'INSTAGRAM:POST', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }]);
    // The brand changes its mind after sending: the invitation she was sent is unchanged.
    await ctx.db
      .update(schema.campaigns)
      .set({ deliverables: [{ key: 'TIKTOK:VIDEO', platform: 'TIKTOK', format: 'VIDEO', quantity: 5 }] })
      .where(eq(schema.campaigns.id, campaignId));
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}`).set(asInfluencer());
    expect(res.body.deliverables).toEqual([{ key: 'INSTAGRAM:POST', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }]);
  });
});

/**
 * The document is what the app's client is built from: a field the response schema omits is a field the generated
 * client cannot name, however plainly the body carries it.
 */
describe('the document declares the ask on both reads', () => {
  it('publishes deliverables on the list row and on the detail', () => {
    const doc = buildDocument(ctx.app) as any;
    const named = (ref: string) => doc.components.schemas[ref.split('/').pop() as string];
    // The list answers an array of rows - the row is behind the array's items - and the detail answers one row.
    const list = doc.paths['/v1/influencer/invitations'].get.responses['200'].content['application/json'].schema;
    const listRow = named(list.items.$ref);
    const detail = named(doc.paths['/v1/influencer/invitations/{id}'].get.responses['200'].content['application/json'].schema.$ref);
    expect(listRow.properties.deliverables).toBeTruthy();
    expect(detail.properties.deliverables).toBeTruthy();
  });
});
