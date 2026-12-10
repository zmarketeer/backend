import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, desc, eq, ne } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, tokenFor, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let adminToken: string;
let herToken: string;
let otherToken: string;
let herProfileId: string;

const asHer = () => ({ Authorization: `Bearer ${herToken}` });
const asOther = () => ({ Authorization: `Bearer ${otherToken}` });
const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  const seed = await seededContext(ctx);
  adminToken = seed.adminToken;
  herToken = seed.influencerToken;
  herProfileId = seed.influencerProfileId;

  const [mine] = await ctx.db
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, seed.influencerProfileId));
  const [other] = await ctx.db
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(and(ne(schema.influencers.id, seed.influencerProfileId), ne(schema.influencers.userId, mine.userId!)));
  otherToken = await tokenFor(ctx, other.userId!, 'INFLUENCER');
}, 60000);

afterAll(async () => {
  await ctx.close();
});

describe('asking to be verified', () => {
  it('starts with nothing, opens one request, and refuses a second while it is open', async () => {
    const before = await request(ctx.http()).get('/v1/influencer/verification').set(asHer());
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ isVerified: false, canRequest: true, request: null });

    const asked = await request(ctx.http()).post('/v1/influencer/verification/request').set(asHer()).send({ note: 'حسابي موثق في منصات تانية' });
    expect(asked.status).toBe(201);
    expect(asked.body.status).toBe('PENDING');

    const after = await request(ctx.http()).get('/v1/influencer/verification').set(asHer());
    expect(after.body.canRequest).toBe(false);
    expect(after.body.request).toMatchObject({ id: asked.body.id, status: 'PENDING' });

    const again = await request(ctx.http()).post('/v1/influencer/verification/request').set(asHer()).send({});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('VERIFICATION_REQUEST_OPEN');

    // The queue reads pending requests, and the dashboard tile counts the same population.
    const queue = await request(ctx.http()).get('/v1/admin/verification-requests?status=PENDING').set(asAdmin());
    expect(queue.status).toBe(200);
    expect(queue.body.items.some((row: { id: string }) => row.id === asked.body.id)).toBe(true);
    expect(queue.body.total).toBeGreaterThanOrEqual(1);
    const stats = await request(ctx.http()).get('/v1/admin/stats').set(asAdmin());
    expect(stats.body.pending_verifications).toBe(queue.body.total);
  });

  it('carries the reason to her, holds her for the cooldown, and writes one audit row', async () => {
    const [open] = await ctx.db
      .select({ id: schema.verificationRequests.id })
      .from(schema.verificationRequests)
      .where(eq(schema.verificationRequests.status, 'PENDING'))
      .orderBy(desc(schema.verificationRequests.requestedAt))
      .limit(1);

    const refused = await request(ctx.http())
      .post(`/v1/admin/verification-requests/${open.id}/reject`)
      .set(asAdmin())
      .send({ reason: 'الصور مش واضحة' });
    expect(refused.status).toBe(201);
    expect(refused.body).toMatchObject({ status: 'REJECTED', decisionReason: 'الصور مش واضحة', isVerified: false });

    // She is told why, on the read, and she is told when she may ask again.
    const mine = await request(ctx.http()).get('/v1/influencer/verification').set(asHer());
    expect(mine.body.request).toMatchObject({ status: 'REJECTED', decisionReason: 'الصور مش واضحة' });
    expect(mine.body.canRequest).toBe(false);
    expect(mine.body.cooldownDays).toBeGreaterThan(0);
    expect(mine.body.cooldownEndsAt).toBeTruthy();

    // The wait is on the refusal, not a lock: a new request inside it is refused with the end date.
    const tooSoon = await request(ctx.http()).post('/v1/influencer/verification/request').set(asHer()).send({});
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.body.code).toBe('VERIFICATION_COOLDOWN');
    expect(tooSoon.body.cooldownEndsAt).toBeTruthy();

    // A refusal is not a signup rejection: the signup gate and its own reason are untouched.
    const [profile] = await ctx.db
      .select({ approvalStatus: schema.influencers.approvalStatus, rejectionReason: schema.influencers.rejectionReason })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, herProfileId));
    expect(profile.approvalStatus).toBe('APPROVED');
    expect(profile.rejectionReason).toBeNull();

    // One audit row, written by the decision, naming the request and the admin.
    const audit = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, open.id), eq(schema.auditEvents.action, 'VERIFICATION_REJECTED')));
    expect(audit).toHaveLength(1);
    expect(audit[0].scope).toBe('PLATFORM');
    expect(audit[0].actorKind).toBe('USER');
    expect(audit[0].metadata).toMatchObject({ reason: 'الصور مش واضحة' });

    // Once the wait has passed she may ask again: the window is a date, not a permanent refusal.
    await ctx.db
      .update(schema.verificationRequests)
      .set({ decidedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.verificationRequests.id, open.id));
    const later = await request(ctx.http()).get('/v1/influencer/verification').set(asHer());
    expect(later.body.canRequest).toBe(true);
    expect(later.body.cooldownEndsAt).toBeNull();
  });
});

describe('deciding a request', () => {
  it('approves once, answers a repeat with the state it already has, and refuses the other direction', async () => {
    const asked = await request(ctx.http()).post('/v1/influencer/verification/request').set(asOther()).send({});
    expect(asked.status).toBe(201);

    const approved = await request(ctx.http()).post(`/v1/admin/verification-requests/${asked.body.id}/approve`).set(asAdmin());
    expect(approved.status).toBe(201);
    expect(approved.body).toMatchObject({ status: 'APPROVED', isVerified: true });

    // A double-click on approve is not a failure: the answer is the state that is already there.
    const again = await request(ctx.http()).post(`/v1/admin/verification-requests/${asked.body.id}/approve`).set(asAdmin());
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ id: asked.body.id, status: 'APPROVED', isVerified: true });

    // The other direction is a real conflict.
    const flip = await request(ctx.http())
      .post(`/v1/admin/verification-requests/${asked.body.id}/reject`)
      .set(asAdmin())
      .send({ reason: 'بعد المراجعة' });
    expect(flip.status).toBe(409);
    expect(flip.body.code).toBe('VERIFICATION_ALREADY_DECIDED');

    // Her badge is the profile's own fact, and it now reads verified.
    const hers = await request(ctx.http()).get('/v1/influencer/verification').set(asOther());
    expect(hers.body).toMatchObject({ isVerified: true, request: { status: 'APPROVED' } });

    // A rejection needs a reason: the decision is what she is shown.
    const asked2 = await request(ctx.http()).post('/v1/influencer/verification/request').set(asHer()).send({});
    expect(asked2.status).toBe(201);
    const noReason = await request(ctx.http()).post(`/v1/admin/verification-requests/${asked2.body.id}/reject`).set(asAdmin()).send({});
    expect(noReason.status).toBe(400);
  });
});
