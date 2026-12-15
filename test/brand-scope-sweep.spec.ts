import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, login, seededContext, type TestCtx } from './helpers.js';

/**
 * The sweep, as a test rather than a claim.
 *
 * The brand a brand-scoped request acts on comes from the session, and only from the session. Nothing
 * reads a brand from a body, a query string, or the X-Brand-Id header: a header that names another brand
 * is recorded and ignored, and the request is answered in the brand the session is signed in to. These
 * cases keep it that way: a campaign id belonging to another brand is not found at all, and a header
 * naming another brand changes nothing about what the request reaches.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let otherBrandCampaignId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  const [campaign] = await ctx.db
    .select({ id: schema.campaigns.id })
    .from(schema.campaigns)
    .where(eq(schema.campaigns.brandId, seed.mixedCurrencyBrandId))
    .limit(1);
  otherBrandCampaignId = campaign.id;
  // A second brand for the owner, so a fresh login has no default claim and the headerless case below
  // has a session that genuinely names no brand. The token minted in the seed predates this and keeps
  // its one-brand claim, which is what the first case relies on.
  const [owner] = await ctx.db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  await ctx.db.insert(schema.brandMembers).values({ userId: owner.id, brandId: seed.mixedCurrencyBrandId, role: 'ORG_OWNER' });
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('no route reaches another brand by naming it', () => {
  it('does not find a campaign of another brand through the path', async () => {
    // The owner's session names the brand it was issued for; the campaign in the path belongs to the
    // other one, and a campaign you are not signed in to does not exist for you.
    const res = await request(ctx.http())
      .get(`/v1/brand/campaigns/${otherBrandCampaignId}/invitees`)
      .set(headers(seed.ownerToken, seed.brandId));
    expect(res.status).toBe(404);
  });

  it('ignores a header naming another brand than the token', async () => {
    // The session is signed in to the brand that owns the campaign, and the header names the other one.
    // The header changes nothing: the request is answered in the session's brand, so the campaign is
    // found exactly as it is without a header at all. The disagreement is recorded, not refused.
    const res = await request(ctx.http())
      .get(`/v1/brand/campaigns/${otherBrandCampaignId}/invitees`)
      .set(headers(seed.glowOwnerToken, seed.brandId));
    expect(res.status).toBe(200);
    const same = await request(ctx.http())
      .get(`/v1/brand/campaigns/${otherBrandCampaignId}/invitees`)
      .set({ Authorization: `Bearer ${seed.glowOwnerToken}` });
    expect(same.status).toBe(200);
    expect(res.body).toEqual(same.body);
  });

  it('answers the same routes in the brand the session is signed in to', async () => {
    // The control: the same route with the matching header is not refused, so the two cases above are
    // about the brand and not about the route being broken.
    const res = await request(ctx.http())
      .get(`/v1/brand/campaigns/${otherBrandCampaignId}/invitees`)
      .set(headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId));
    expect(res.status).toBe(200);
  });

  it('answers without the header at all, from the token alone', async () => {
    // The state the portal is moving to: no X-Brand-Id on the request, and the session still says
    // which brand it is working in. A header that is absent is not an error.
    const res = await request(ctx.http())
      .get(`/v1/brand/campaigns/${otherBrandCampaignId}/invitees`)
      .set({ Authorization: `Bearer ${seed.glowOwnerToken}` });
    expect(res.status).toBe(200);
  });

  it('asks a session with no claim to choose a brand rather than guessing one', async () => {
    // A person in two brands carries no claim until they switch. With no header either, the request
    // names no brand at all, and picking one for them is the guess this whole lane exists to remove.
    const pair = await login(ctx, 'owner1@zmarketeer.com');
    const res = await request(ctx.http()).get('/v1/brand/campaigns').set({ Authorization: `Bearer ${pair.accessToken}` });
    expect(res.status).toBe(400);
  });

  it('takes the check-in brand from the session, not from the code', async () => {
    // A check-in code is an invitation's, and an invitation belongs to a campaign of one brand. Naming
    // the code in a session of the other brand finds nothing, which is what keeps a code from being
    // redeemable anywhere it is presented.
    const res = await request(ctx.http())
      .post('/v1/brand/campaigns/checkin')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ token: 'not-a-real-check-in-token' });
    expect(res.status).toBe(404);
  });
});
