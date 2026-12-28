import request from 'supertest';
import { asc, eq } from 'drizzle-orm';
import { createSeededTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Advertiser ratings: one row per brand, campaign and influencer. Nothing is seeded, so an
 * influencer nobody rated has a null average and a count of zero, not a zero score.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
// Each case rates its own influencer, so the averages are not built out of the previous case's rows.
let subjects: string[] = [];
let nextSubject = 0;
const subject = () => subjects[nextSubject++];
const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
  // The campaign these cases invite into is created against the seed's first branch, which is Egyptian,
  // and an invitation refuses an influencer who does not work in the campaign's country. So the subjects
  // are the influencers who work in Egypt, not simply the oldest rows in the table.
  const rows = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(eq(schema.influencers.countryCode, 'EG'))
    .orderBy(asc(schema.influencers.createdAt))
    .limit(8);
  subjects = rows.map((row) => row.id);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

/** A campaign this brand can invite into, activated by the platform, with the invitation in place. */
async function campaignWithInvitation(name: string, influencerId: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 40000, branchIds: [seed.branchIds[0]] });
  expect(created.status).toBe(201);
  const activated = await request(ctx.http())
    .post(`/v1/admin/campaigns/${created.body.id}/status`)
    .set(platform())
    .send({ status: 'COLLECTING_RESPONSES' });
  expect(activated.status).toBe(201);
  const invited = await request(ctx.http())
    .post(`/v1/brand/campaigns/${created.body.id}/invitations`)
    .set(brand())
    .send({ influencerIds: [influencerId] });
  expect(invited.status).toBe(201);
  return created.body.id as string;
}

const rate = (influencerId: string, score: number, campaignId: string, comment?: string) =>
  request(ctx.http())
    .post(`/v1/brand/influencers/${influencerId}/ratings`)
    .set(brand())
    .send({ campaignId, score, ...(comment ? { comment } : {}) });

describe('advertiser rating', () => {
  it('reports a null average and a count of zero for an influencer nobody rated', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${subject()}`).set(brand());
    expect(res.status).toBe(200);
    expect(res.body.advertiserRating).toEqual({ average: null, count: 0 });
  });

  it('refuses a score outside one to five', async () => {
    const who = subject();
    const campaignId = await campaignWithInvitation('Rating bounds', who);
    expect((await rate(who, 0, campaignId)).status).toBe(400);
    expect((await rate(who, 6, campaignId)).status).toBe(400);
    expect((await rate(who, 2.5, campaignId)).status).toBe(400);
  });

  it('refuses a rating for a campaign the influencer was never invited to', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'No invitation', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 10000, branchIds: [seed.branchIds[0]] });
    const res = await rate(subject(), 4, created.body.id);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('not invited');
  });

  it('records one rating and reports it with its count', async () => {
    const who = subject();
    const campaignId = await campaignWithInvitation('Rating one', who);
    const res = await rate(who, 5, campaignId, 'تغطية في وقتها');
    expect(res.status).toBe(201);
    expect(res.body.score).toBe(5);
    expect(res.body.rating).toEqual({ average: 5, count: 1 });
  });

  it('corrects the same rating instead of stacking a second one', async () => {
    const who = subject();
    const campaignId = await campaignWithInvitation('Rating corrected', who);
    await rate(who, 2, campaignId);
    const again = await rate(who, 4, campaignId);
    expect(again.status).toBe(201);
    expect(again.body.rating).toEqual({ average: 4, count: 1 });
  });

  it('shows the brand its own score on the invitation row, and null before it rates', async () => {
    const who = subject();
    const campaignId = await campaignWithInvitation('Rating on the row', who);
    const before = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
    expect(before.status).toBe(200);
    const row = () => before.body.invitations.find((invitation: any) => invitation.influencerId === who);
    expect(row().myRating).toBeNull();

    await rate(who, 4, campaignId, 'محتوى مرتب');
    const after = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
    const rated = after.body.invitations.find((invitation: any) => invitation.influencerId === who);
    expect(rated.myRating).toEqual({ score: 4, comment: 'محتوى مرتب' });
  });

  it('averages across campaigns, and the profile carries the same figure', async () => {
    const who = subject();
    const first = await campaignWithInvitation('Rating average one', who);
    const second = await campaignWithInvitation('Rating average two', who);
    await rate(who, 5, first);
    await rate(who, 2, second);

    const profile = await request(ctx.http()).get(`/v1/brand/influencers/${who}`).set(brand());
    expect(profile.body.advertiserRating).toEqual({ average: 3.5, count: 2 });
  });
});
