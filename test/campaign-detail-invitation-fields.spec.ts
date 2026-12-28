import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { buildDocument } from '../src/bootstrap.js';

/**
 * The campaign detail's invitation row: the document and the payload are the same list of fields.
 *
 * The document was advertising six fields the route's select never fetched, so a client generated from it believed
 * in six values that were always `undefined`:
 *
 * - `qrToken`, which must never reach a brand at all: it is a check-in credential, and a brand holding one can
 *   check somebody in or pass it on;
 * - `checkedInAt`, `trackingCode`, `couponCode`, `expiresAt`, `updatedAt`, none of which any screen asks for today.
 *
 * The rule this pins is the one on the card: make the document match the route, and add a field to the payload only
 * when a screen is actually asking for it. The two nearest to being wanted are named in the controller so the next
 * person does not have to re-derive them.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => headers(seed.adminToken, seed.brandId);
/** A campaign can only be invited to once the platform has moved it to collecting responses. */
const collectAsPlatform = (id: string) =>
  request(ctx.http()).post(`/v1/admin/campaigns/${id}/status`).set(platform()).send({ status: 'COLLECTING_RESPONSES' });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 2);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

/** The fields the route returns, and the only ones the document may promise. */
const FIELDS = [
  'id',
  'campaignId',
  'influencerId',
  'influencerName',
  'branchId',
  'status',
  'executionStatus',
  'offerNet',
  'offerSource',
  'proposedNet',
  'proposedAt',
  'priceApprovedAt',
  'visitAt',
  'createdAt',
  'late',
  'myRating',
  'tier',
].sort();

const invitationItem = () => {
  const doc = buildDocument(ctx.app) as any;
  const detail = doc.paths['/v1/brand/campaigns/{id}'].get.responses['200'].content['application/json'].schema;
  const schema = doc.components.schemas[detail.$ref.split('/').pop() as string];
  const items = schema.properties.invitations.items;
  return items.$ref ? doc.components.schemas[items.$ref.split('/').pop() as string] : items;
};

describe('the campaign detail invitation item', () => {
  it('advertises exactly the fields the route returns, and no others', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({
        deliverables: [{ key: 'post', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }],
        name: 'Row fields campaign',
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        budget: 50_000,
        branchIds: [seed.branchIds[0]],
      });
    expect(created.status, `fixture: campaign create ${JSON.stringify(created.body)}`).toBe(201);
    expect((await collectAsPlatform(created.body.id)).status).toBe(201);
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${created.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(invited.status, `fixture: invite ${JSON.stringify(invited.body)}`).toBe(201);

    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.invitations.length).toBeGreaterThan(0);

    // Both directions, on a real row: nothing the document promises is missing from the payload, and nothing the
    // payload carries is missing from the document.
    const row = detail.body.invitations[0] as Record<string, unknown>;
    expect(Object.keys(row).sort()).toEqual(FIELDS);
    expect(Object.keys(invitationItem().properties).sort()).toEqual(FIELDS);
  });

  it('never advertises her check-in token or her codes on any brand route', () => {
    // The portal was searched for all three: `qrToken`, `trackingCode` and `couponCode` appear zero times in
    // zmarketeer/client-portal, and the influencer app is the only client that reads the token. So the brand side
    // neither needs nor should be offered them - a brand holding a token can check somebody in or pass it on.
    const doc = buildDocument(ctx.app) as any;
    const brandPaths = Object.entries(doc.paths as Record<string, unknown>).filter(([path]) => path.startsWith('/v1/brand'));
    expect(brandPaths.length).toBeGreaterThan(0);
    for (const [path, definition] of brandPaths) {
      const text = JSON.stringify(definition);
      for (const field of ['qrToken', 'trackingCode', 'couponCode']) {
        expect(text, `${field} is advertised under ${path}`).not.toContain(`"${field}"`);
      }
    }
  });

  it('leaves the same three out of the payload, not only out of the document', async () => {
    // The document is half of it. The routes that answer one invitation return the row the database wrote, so the
    // token would still be on the wire without `brandInvitation`.
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({
        deliverables: [{ key: 'post', platform: 'INSTAGRAM', format: 'POST', quantity: 1 }],
        name: 'No credential campaign',
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        budget: 50_000,
        branchIds: [seed.branchIds[0]],
      });
    expect(created.status, `fixture: campaign create ${JSON.stringify(created.body)}`).toBe(201);
    expect((await collectAsPlatform(created.body.id)).status).toBe(201);
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${created.body.id}/invitations`)
      .set(brand())
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(invited.status, `fixture: invite ${JSON.stringify(invited.body)}`).toBe(201);
    expect(invited.body.invitations.length).toBeGreaterThan(0);
    for (const row of invited.body.invitations as Record<string, unknown>[]) {
      for (const field of ['qrToken', 'trackingCode', 'couponCode']) {
        expect(Object.keys(row)).not.toContain(field);
      }
    }
  });
});
