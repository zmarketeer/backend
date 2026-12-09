import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let coverageId: string;
let invitationId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
  const [row] = await ctx.db
    .select({ id: schema.coverages.id, invitationId: schema.coverages.invitationId })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.campaigns.brandId, seed.brandId))
    .limit(1);
  coverageId = row.id;
  invitationId = row.invitationId;
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const brand = () => headers(seed.ownerToken, seed.brandId);

describe('the comment thread on a coverage', () => {
  it('adds a comment and reads it back on the thread', async () => {
    const res = await request(ctx.http())
      .post(`/v1/brand/coverages/${coverageId}/comments`)
      .set(brand())
      .send({ body: '  من فضلك أضف وسم الفرع في الإطار الأول  ' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      coverageId,
      body: 'من فضلك أضف وسم الفرع في الإطار الأول',
      authorKind: 'BRAND',
    });
    expect(typeof res.body.authorName).toBe('string');
    expect(res.body.authorName.length).toBeGreaterThan(0);
    expect(res.body.createdAt).not.toBeNull();

    const thread = await request(ctx.http()).get(`/v1/brand/coverages/${coverageId}/comments`).set(brand());
    expect(thread.status).toBe(200);
    expect(thread.body.map((c: { id: string }) => c.id)).toContain(res.body.id);
  });

  it('leaves the coverage exactly as it was: no status, no reviewer, no decision', async () => {
    // A comment is a sentence, not a decision. If it moved the status the brand would have decided
    // the deliverable by talking to it, and the queue would disagree with what they think they did.
    const [before] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, coverageId));
    const [invitationBefore] = await ctx.db
      .select({ executionStatus: schema.invitations.executionStatus })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, invitationId));

    const res = await request(ctx.http())
      .post(`/v1/brand/coverages/${coverageId}/comments`)
      .set(brand())
      .send({ body: 'تعليق ثانٍ على نفس الملف' });
    expect(res.status).toBe(201);

    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, coverageId));
    expect(after.status).toBe(before.status);
    expect(after.reviewedAt).toEqual(before.reviewedAt);
    expect(after.deciderKind).toBe(before.deciderKind);
    expect(after.reviewedBy).toBe(before.reviewedBy);
    expect(after.feedback).toBe(before.feedback);
    const [invitationAfter] = await ctx.db
      .select({ executionStatus: schema.invitations.executionStatus })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, invitationId));
    expect(invitationAfter.executionStatus).toBe(invitationBefore.executionStatus);
  });

  it('keeps the comments in the order they were written', async () => {
    const thread = await request(ctx.http()).get(`/v1/brand/coverages/${coverageId}/comments`).set(brand());
    expect(thread.status).toBe(200);
    // Two comments are already on the thread by now; an empty list would sort trivially and prove
    // nothing about the order.
    expect(thread.body.length).toBeGreaterThanOrEqual(2);
    const stamps = thread.body.map((c: { createdAt: string }) => new Date(c.createdAt).getTime());
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
  });

  it('refuses a comment with no words in it', async () => {
    for (const body of ['', '   ', '\n\t']) {
      const res = await request(ctx.http())
        .post(`/v1/brand/coverages/${coverageId}/comments`)
        .set(brand())
        .send({ body });
      expect(res.status).toBe(400);
    }
  });

  it("does not answer for another brand's coverage", async () => {
    // Glow's owner is a real brand user; the row is Nile's. A thread is not something one brand
    // reads or writes on another brand's deliverable, so it is not found rather than forbidden.
    const other = headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);
    const read = await request(ctx.http()).get(`/v1/brand/coverages/${coverageId}/comments`).set(other);
    expect(read.status).toBe(404);
    const write = await request(ctx.http())
      .post(`/v1/brand/coverages/${coverageId}/comments`)
      .set(other)
      .send({ body: 'تعليق من براند آخر' });
    expect(write.status).toBe(404);
  });
});
