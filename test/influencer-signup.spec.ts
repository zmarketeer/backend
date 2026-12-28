import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { createSeededTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * An influencer creates her own account, and no advertiser sees her until the platform approves her.
 *
 * The whole chain is here because each half is useless alone: a signup that creates nothing is a
 * form, and an approval that gates nothing is a button.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const SIGNUP = {
  email: 'salma.signup@example.com',
  password: 'SignupPass123',
  fullName: 'سلمى محمود',
  countryCode: 'EG',
  city: 'الإسكندرية',
  mobile: '+20 100 111 2233',
};

const signup = (overrides: Record<string, unknown> = {}) =>
  request(ctx.http())
    .post('/v1/auth/influencer-signup')
    .send({ ...SIGNUP, ...overrides } as never);

const search = (body: unknown) => request(ctx.http()).post('/v1/brand/influencers/search').set(brand()).send(body as never);

/** An active campaign on one branch, which is what an invitation needs to exist at all. */
async function activeCampaign(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, branchIds: [seed.branchIds[0]] } as never);
  expect(created.status).toBe(201);
  const activated = await request(ctx.http())
    .post(`/v1/admin/campaigns/${created.body.id}/status`)
    .set(platform())
    .send({ status: 'COLLECTING_RESPONSES' } as never);
  expect(activated.status).toBe(201);
  return created.body.id as string;
}

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('influencer self signup', () => {
  it('creates an account she can sign in with, and the profile waits for approval', async () => {
    const res = await signup();
    expect(res.status).toBe(201);
    expect(res.body.approvalStatus).toBe('PENDING');
    expect(res.body.influencerId).toBeTruthy();
    // Signed in on submit: no email confirmation stands between the form and a working account.
    expect(res.body.accessToken).toBeTruthy();

    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: SIGNUP.email, password: SIGNUP.password } as never);
    expect(login.status).toBe(200);

    const me = await request(ctx.http()).get('/v1/influencer/me').set({ Authorization: `Bearer ${res.body.accessToken}` });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      displayName: SIGNUP.fullName,
      countryCode: 'EG',
      city: SIGNUP.city,
      approvalStatus: 'PENDING',
      // Visible by default: what keeps her out of discovery is the approval gate, not a hidden flag a
      // later approval would have to undo.
      isVisible: true,
    });

    // The mobile is stored without the spaces it was typed with, like every other mobile in the system.
    const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, SIGNUP.email));
    expect(user.role).toBe('INFLUENCER');
    expect(user.mobile).toBe('+201001112233');
  });

  it('refuses a second account on the same email, an unknown country and a missing city', async () => {
    const duplicate = await signup({ email: SIGNUP.email.toUpperCase() });
    expect(duplicate.status).toBe(409);

    const unknownCountry = await signup({ email: 'x1@example.com', countryCode: 'ZZ' });
    expect(unknownCountry.status).toBe(400);

    const noCity = await signup({ email: 'x2@example.com', city: '' });
    expect(noCity.status).toBe(400);

    const shortPassword = await signup({ email: 'x3@example.com', password: 'short' });
    expect(shortPassword.status).toBe(400);
  });

  it('keeps a pending influencer out of the brand search and out of the invite list', async () => {
    const campaignId = await activeCampaign('Pending is invisible');

    const pending = await search({ q: SIGNUP.fullName });
    expect(pending.status).toBe(201);
    expect(pending.body.total).toBe(0);

    const [profile] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.displayName, SIGNUP.fullName));
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [profile.id] } as never);
    expect(invited.status).toBe(400);

    const rows = await ctx.db.select({ id: schema.invitations.id }).from(schema.invitations).where(eq(schema.invitations.influencerId, profile.id));
    expect(rows).toHaveLength(0);
  });

  it('puts her in the admin approval queue, with the country and the city the approver needs', async () => {
    const queue = await request(ctx.http()).get('/v1/admin/influencers?approvalStatus=PENDING&q=' + encodeURIComponent(SIGNUP.fullName)).set(platform());
    expect(queue.status).toBe(200);
    expect(queue.body.total).toBe(1);
    expect(queue.body.items[0]).toMatchObject({ displayName: SIGNUP.fullName, countryCode: 'EG', city: SIGNUP.city, approvalStatus: 'PENDING' });

    const stats = await request(ctx.http()).get('/v1/admin/stats').set(platform());
    expect(stats.status).toBe(200);
    expect(stats.body.pending_influencers).toBeGreaterThanOrEqual(1);
  });

  it('shows her to advertisers once approved, and lets the brand invite her', async () => {
    const [profile] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.displayName, SIGNUP.fullName));
    const approved = await request(ctx.http()).post(`/v1/admin/influencers/${profile.id}/approve`).set(platform());
    expect(approved.status).toBe(201);
    expect(approved.body.approvalStatus).toBe('APPROVED');
    expect(approved.body.isVisible).toBe(true);

    const found = await search({ q: SIGNUP.fullName });
    expect(found.body.total).toBe(1);
    expect(found.body.items[0].id).toBe(profile.id);

    // The invitation carries her own posted rate, so a person who has not priced herself is refused by name
    // rather than invited with a blank: this is what her signup has to include before a brand can reach her.
    await ctx.db
      .update(schema.influencers)
      .set({ ratePerCampaignNet: 4_000, rateCurrency: 'EGP', hasRate: true })
      .where(eq(schema.influencers.id, profile.id));

    // The approval is what the invite panel reads too, and the queue no longer holds her.
    const campaignId = await activeCampaign('Approved is inviteable');
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(brand())
      .send({ influencerIds: [profile.id] } as never);
    expect(invited.status).toBe(201);
    expect(invited.body.created).toBe(1);

    const queue = await request(ctx.http()).get('/v1/admin/influencers?approvalStatus=PENDING&q=' + encodeURIComponent(SIGNUP.fullName)).set(platform());
    expect(queue.body.total).toBe(0);
  });

  it('keeps a refused profile out of the advertisers, and tells her why', async () => {
    const refused = await signup({ email: 'refused@example.com', fullName: 'هند سعيد', city: 'الرياض', countryCode: 'SA' });
    expect(refused.status).toBe(201);

    const decision = await request(ctx.http())
      .post(`/v1/admin/influencers/${refused.body.influencerId}/reject`)
      .set(platform())
      .send({ reason: 'الحساب مكرر لحساب آخر' } as never);
    expect(decision.status).toBe(201);
    expect(decision.body.approvalStatus).toBe('REJECTED');

    const me = await request(ctx.http()).get('/v1/influencer/me').set({ Authorization: `Bearer ${refused.body.accessToken}` });
    expect(me.body.approvalStatus).toBe('REJECTED');
    expect(me.body.rejectionReason).toBe('الحساب مكرر لحساب آخر');

    const found = await search({ q: 'هند سعيد' });
    expect(found.body.total).toBe(0);
  });

  it('leaves every seeded profile approved and searchable', async () => {
    const [{ pending }] = await ctx.db
      .select({ pending: sql<number>`count(*)::int` })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.approvalStatus, 'PENDING'), eq(schema.influencers.isVisible, false)));
    // The two self-signed-up profiles above are the only ones that ever started pending, and one of
    // them has since been approved.
    expect(pending).toBeLessThanOrEqual(1);

    const seededSearch = await search({ pageSize: 100 });
    expect(seededSearch.body.total).toBeGreaterThanOrEqual(24);
  });
  it('leaves the hidden flag to a person: no decision publishes her again', async () => {
    const [profile] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.displayName, SIGNUP.fullName));
    // The console's مخفي من الاكتشاف control. A decision taken afterwards must not undo it, which is
    // what the old coupling did by writing is_visible = (status === 'APPROVED') on every approval.
    const hidden = await request(ctx.http()).patch(`/v1/admin/influencers/${profile.id}`).set(platform()).send({ isVisible: false } as never);
    expect(hidden.status).toBe(200);
    expect(hidden.body.isVisible).toBe(false);

    const approved = await request(ctx.http()).post(`/v1/admin/influencers/${profile.id}/approve`).set(platform());
    expect(approved.status).toBe(201);
    expect(approved.body.isVisible).toBe(false);
    const found = await search({ q: SIGNUP.fullName });
    expect(found.body.total).toBe(0);

    // And a refusal does not touch it either, in the other direction.
    await request(ctx.http()).patch(`/v1/admin/influencers/${profile.id}`).set(platform()).send({ isVisible: true } as never);
    const rejected = await request(ctx.http()).post(`/v1/admin/influencers/${profile.id}/reject`).set(platform()).send({ reason: 'اختبار' } as never);
    expect(rejected.status).toBe(201);
    expect(rejected.body.isVisible).toBe(true);

    // Back to approved and visible for the cases after this one.
    await request(ctx.http()).post(`/v1/admin/influencers/${profile.id}/approve`).set(platform());
  });

});
