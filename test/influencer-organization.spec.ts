import request from 'supertest';
import { eq, ne, sql } from 'drizzle-orm';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let invitationId: string;
let campaignId: string;
let otherInvitationId: string;

/** The screens read the campaign's state, so each test sets it rather than inheriting the seed's. */
async function campaignStatus(status: 'ACTIVE' | 'COMPLETED') {
  await ctx.db.update(schema.campaigns).set({ status }).where(eq(schema.campaigns.id, campaignId));
}

const auth = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
  const [row] = await ctx.db
    .select({ invitationId: schema.invitations.id, campaignId: schema.campaigns.id })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.invitations.influencerId, seed.influencerProfileId))
    .limit(1);
  invitationId = row.invitationId;
  campaignId = row.campaignId;
  // An invitation that belongs to somebody else: it must not be found at all.
  const [other] = await ctx.db
    .select({ id: schema.invitations.id })
    .from(schema.invitations)
    .where(ne(schema.invitations.influencerId, seed.influencerProfileId))
    .limit(1);
  otherInvitationId = other.id;
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the organization behind a campaign', () => {
  it('is named, with its branches, and with no rating until somebody rates it', async () => {
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.name.length).toBeGreaterThan(0);
    expect(res.body.branches.length).toBeGreaterThan(0);
    expect(res.body.branches.filter((b: { isCampaignBranch: boolean }) => b.isCampaignBranch).length).toBe(1);
    // No rows means no average: null and a count of zero, never a drawn zero.
    expect(res.body.rating).toMatchObject({ average: null, count: 0 });
  });

  it('reports what the platform does not hold as not available, not as a zero', async () => {
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(res.status).toBe(200);
    // The organization publishes from the one account the seed gives it - a brand snapshot names the accounts it
    // measured, so the demo has to have one - and holds nothing else: no about, no website, no registry.
    expect(res.body).toMatchObject({ about: null, website: null, registry: null });
    expect(res.body.accounts).toEqual([{ platform: 'INSTAGRAM', handle: expect.stringMatching(/^[a-z0-9]+$/) }]);
    expect(res.body.rating.paymentCommitmentPct).toBeNull();
    // No badge until a person sets one, and the flag is a boolean rather than a missing field.
    expect(res.body.verified).toBe(false);
    // Hours are a list of windows, and a branch the seed gave windows to lists them in its own clock.
    expect(Array.isArray(res.body.branches[0].hours)).toBe(true);
    expect(res.body.reviews).toMatchObject({ count: 0, items: [] });
  });

  it('serves the register number the console records, and says nothing when none is recorded', async () => {
    // The column exists and the console writes it, so the screen must read it rather than print "not
    // available" over a fact the platform holds. Empty stays null: nothing invented, no placeholder.
    // The organization behind THIS invitation, not whichever one the table lists first: an unordered limit(1)
    // only picked the right row while the seed happened to lay the rows out in one order.
    const [org] = await ctx.db
      .select({ id: schema.brands.organizationId })
      .from(schema.campaigns)
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .where(eq(schema.campaigns.id, campaignId));
    const setRegister = (value: string | null) =>
      ctx.db.execute(sql`update organizations set commercial_register = ${value} where id = ${org!.id}::uuid`);

    await setRegister('CR-40311');
    const withRegister = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(withRegister.status).toBe(200);
    expect(withRegister.body.registry).toEqual({ status: 'RECORDED', label: 'CR-40311' });

    await setRegister(null);
    const without = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(without.body.registry).toBeNull();
  });

  it('lists each visit window as a day and two clock times, in the branch\'s own time', async () => {
    // The app lays this out and prints the Arabic day name, so the server sends the number and the
    // times and nothing else: a sentence here would be a second place the wording lives.
    const before = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    const target = (before.body.branches as { id: string; isCampaignBranch: boolean }[]).find((b) => b.isCampaignBranch)!;

    await ctx.db.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, target.id));
    const cleared = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    const emptied = (cleared.body.branches as { id: string; hours: unknown[] }[]).find((b) => b.id === target.id)!;
    // No window is an empty list, never a blank line and never a guessed one.
    expect(emptied.hours).toEqual([]);

    await ctx.db.insert(schema.visitWindows).values([
      { branchId: target.id, dayOfWeek: 1, startsAt: '10:00:00', endsAt: '13:30:00', maxVisitors: 4 },
      { branchId: target.id, dayOfWeek: 4, startsAt: '09:15:00', endsAt: '12:00:00', maxVisitors: 4 },
    ]);

    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(res.status).toBe(200);
    const listed = (res.body.branches as { id: string; hours: { day: number; from: string; to: string }[] }[]).find((b) => b.id === target.id)!;
    expect(listed.hours).toEqual([
      { day: 1, from: '10:00', to: '13:30' },
      { day: 4, from: '09:15', to: '12:00' },
    ]);
  });

  it('carries the words, the handles and the badge the console recorded, and nothing it invented', async () => {
    // The console writes these; the influencer's screen is where they are read. Nothing on this path
    // infers a badge or a payment record: the badge comes from a person, the percentage from a ledger
    // that does not exist yet.
    const profile = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    const orgId = profile.body.id as string;
    const admin = { Authorization: `Bearer ${seed.adminToken}` };
    const saved = await request(ctx.http())
      .patch(`/v1/admin/organizations/${orgId}`)
      .set(admin)
      .send({
        about: 'مجموعة تجزئة مصرية.',
        website: 'https://nile-retail.example/',
        accounts: [{ platform: 'INSTAGRAM', handle: 'nileretail' }],
        verified: true,
      });
    expect(saved.status).toBe(200);

    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.about).toBe('مجموعة تجزئة مصرية.');
    expect(res.body.website).toBe('https://nile-retail.example/');
    expect(res.body.accounts).toEqual([{ platform: 'INSTAGRAM', handle: 'nileretail' }]);
    expect(res.body.verified).toBe(true);
    // Still null with a verified organization: the badge says a person checked the client, not that the
    // client pays on time.
    expect(res.body.rating.paymentCommitmentPct).toBeNull();
  });

  it('is not found for an invitation that belongs to somebody else', async () => {
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${otherInvitationId}/organization`).set(auth());
    expect(res.status).toBe(404);
  });
});

describe('the rating screen', () => {
  it('stays closed before the campaign completes, and says why in words a screen can print', async () => {
    await campaignStatus('ACTIVE');
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/org-rating`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.canRate).toBe(false);
    expect(typeof res.body.reason).toBe('string');
    // A wire code must never reach a screen, so the reason is a sentence, not a token like NOT_COMPLETED.
    expect(res.body.reason).not.toMatch(/[A-Z]{3,}_/);
  });

  it('carries her own rating, so the screen can show what it is about to correct', async () => {
    await campaignStatus('COMPLETED');
    // Nothing rated yet on a fresh campaign: null, not an empty object.
    const before = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/org-rating`).set(auth());
    expect(before.body.mine).toBeNull();

    await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/org-rating`)
      .set(auth())
      .send({ overall: 5, clarity: 5, welcome: 4, reviewSpeed: 4, tags: ['CLEAR_BRIEF'], comment: 'بريف واضح', showName: true });

    const after = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/org-rating`).set(auth());
    expect(after.body.mine).toMatchObject({ overall: 5, clarity: 5, welcome: 4, reviewSpeed: 4, tags: ['CLEAR_BRIEF'], comment: 'بريف واضح', showName: true });
    expect(after.body.mine.createdAt).toBeTruthy();
    expect(after.body.mine.updatedAt).toBeTruthy();
  });

  it('opens on a completed campaign and the server supplies the chips', async () => {
    await campaignStatus('COMPLETED');
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/org-rating`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.canRate).toBe(true);
    expect(res.body.reason).toBeNull();
    expect(res.body.tags.map((t: { code: string }) => t.code)).toEqual([
      'PUNCTUAL',
      'SMOOTH_CONTACT',
      'CLEAR_BRIEF',
      'GREAT_WELCOME',
      'FAST_PAYMENT',
    ]);
    expect(res.body.tags[0].label.length).toBeGreaterThan(0);
    expect(res.body.campaign.completedOn).not.toBeUndefined();
  });

  it('is refused while the campaign is still running', async () => {
    await campaignStatus('ACTIVE');
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/org-rating`)
      .set(auth())
      .send({ overall: 4, clarity: 4, welcome: 4, reviewSpeed: 4, tags: [], comment: null, showName: true });
    expect(res.status).toBe(409);
    await campaignStatus('COMPLETED');
  });

  it('is stored, and then shows on the organization', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/org-rating`)
      .set(auth())
      .send({ overall: 4, clarity: 5, welcome: 4, reviewSpeed: 3, tags: ['PUNCTUAL', 'FAST_PAYMENT'], comment: 'زيارة منظمة', showName: true });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ overall: 4, tags: ['PUNCTUAL', 'FAST_PAYMENT'], showName: true });

    const org = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(org.body.rating).toMatchObject({ average: 4, count: 1 });
    expect(org.body.reviews.count).toBe(1);
    expect(org.body.reviews.items[0]).toMatchObject({ rating: 4, text: 'زيارة منظمة' });
    expect(org.body.reviews.items[0].authorName.length).toBeGreaterThan(0);
  });

  it('corrects the same campaign rating rather than stacking another', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/org-rating`)
      .set(auth())
      .send({ overall: 2, clarity: 2, welcome: 2, reviewSpeed: 2, tags: [], comment: 'تأخرت المراجعة', showName: false });
    expect(res.status).toBe(201);

    const org = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}/organization`).set(auth());
    expect(org.body.rating).toMatchObject({ average: 2, count: 1 });
    // She asked not to be named: the rating still counts, the review carries no author.
    expect(org.body.reviews.items[0]).toMatchObject({ authorName: null, text: 'تأخرت المراجعة' });
  });

  it('refuses a chip that is not on the server list', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/org-rating`)
      .set(auth())
      .send({ overall: 4, clarity: 4, welcome: 4, reviewSpeed: 4, tags: ['MADE_UP'], comment: null, showName: true });
    expect(res.status).toBe(400);
  });

  it('refuses a comment longer than the box under it', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/org-rating`)
      .set(auth())
      .send({ overall: 4, clarity: 4, welcome: 4, reviewSpeed: 4, tags: [], comment: 'x'.repeat(301), showName: true });
    expect(res.status).toBe(400);
  });

  it('refuses a score outside the five stars', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/org-rating`)
      .set(auth())
      .send({ overall: 6, clarity: 4, welcome: 4, reviewSpeed: 4, tags: [], comment: null, showName: true });
    expect(res.status).toBe(400);
  });

  it('does not let one invitation be rated through another', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${otherInvitationId}/org-rating`)
      .set(auth())
      .send({ overall: 4, clarity: 4, welcome: 4, reviewSpeed: 4, tags: [], comment: null, showName: true });
    expect(res.status).toBe(404);
  });
});
