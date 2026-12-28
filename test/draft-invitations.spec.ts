import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createSeededTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const asInfluencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

describe('an invitation on a campaign that never went live', () => {
  it('is what the seed leaves on a draft, and it stays out of her app', async () => {
    // The demo seed gives a draft an invitation list on purpose, as a brand-side card state. What
    // matters is that none of those rows reach the influencer they name.
    const draftRows = await ctx.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.campaigns.status, 'DRAFT'));
    expect(draftRows.length).toBeGreaterThan(0);

    const list = await request(ctx.http()).get('/v1/influencer/invitations').set(asInfluencer());
    expect(list.status).toBe(200);
    const draftIds = new Set(draftRows.map((row) => row.id));
    expect(list.body.filter((row: { id: string }) => draftIds.has(row.id))).toHaveLength(0);
  });

  it('never reaches her list, and cannot be acted on', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Draft with an offer', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('DRAFT');

    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({
        campaignId: created.body.id,
        influencerId: seed.influencerProfileId,
        branchId: seed.branchIds[0],
        status: 'PENDING',
        executionStatus: 'NOT_BOOKED',
        offerNet: 8500,
        expiresAt: new Date(dayFrom(21)),
      })
      .returning();

    const list = await request(ctx.http()).get('/v1/influencer/invitations').set(asInfluencer());
    expect(list.status).toBe(200);
    expect(list.body.some((row: { campaignId: string }) => row.campaignId === created.body.id)).toBe(false);

    // The same guard sits behind every action, so the row is not found rather than refused later.
    const accept = await request(ctx.http()).post(`/v1/influencer/invitations/${invitation.id}/accept`).set(asInfluencer());
    expect(accept.status).toBe(404);
  });
});
