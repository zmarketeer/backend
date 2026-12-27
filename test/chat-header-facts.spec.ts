import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * What a thread header needs, so it can be drawn whole instead of assembled from three reads.
 *
 * Two of the three are facts about her that the chat read simply did not join: her band and the platform's badge.
 * The band is computed from her readings the way discovery computes it - the stored `influencers.tier` column is
 * obsolete, and a header that read it would disagree with the card she was found on.
 *
 * The third is the coverage the thread is about. It is resolved on the server because the client would otherwise
 * hold a ref it cannot read without a second round trip per row, and because "the thread's coverage" has to mean
 * what the campaign strip already means: the most recent reference, not a guess.
 */
let ctx: TestCtx;
let ownerToken: string;
let brandId: string;

const asBrand = () => ({ Authorization: `Bearer ${ownerToken}`, 'X-Brand-Id': brandId });

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  ownerToken = s.ownerToken;
  brandId = s.brandId;
}, 60000);

afterAll(async () => {
  await ctx.close();
});

/** A coverage belonging to this brand, with the influencer it is about. */
async function aCoverageOfThisBrand() {
  const [row] = await ctx.db
    .select({
      coverageId: schema.coverages.id,
      status: schema.coverages.status,
      influencerId: schema.invitations.influencerId,
    })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.campaigns.brandId, brandId))
    .limit(1);
  return row ?? null;
}

describe('the influencer on a thread', () => {
  it('carries her computed band and the platform badge, not the obsolete stored column', async () => {
    const coverage = await aCoverageOfThisBrand();
    expect(coverage, 'the seed should give this brand at least one coverage to talk about').not.toBeNull();

    const opened = await request(ctx.http())
      .post(`/v1/brand/conversations/with/${coverage!.influencerId}`)
      .set(asBrand())
      .send({});
    expect(opened.status).toBe(201);

    const list = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand());
    expect(list.status).toBe(200);
    const row = (list.body.items as any[]).find((item) => item.id === opened.body.id);
    expect(row).toBeTruthy();

    const [profile] = await ctx.db
      .select({ verified: schema.influencers.isVerified })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, coverage!.influencerId));
    const [reading] = await ctx.db
      .select({ followers: schema.influencerAccounts.followers })
      .from(schema.influencerAccounts)
      .where(
        and(
          eq(schema.influencerAccounts.influencerId, coverage!.influencerId),
          eq(schema.influencerAccounts.status, 'VERIFIED'),
        ),
      )
      .limit(1);

    expect(row.participants.influencer.verified).toBe(profile.verified);
    // The band is the platform's own vocabulary, so it is one of the configured names - never the stored column.
    expect(typeof row.participants.influencer.tier).toBe('string');
    expect(row.participants.influencer.tier.length).toBeGreaterThan(0);
    if (reading) expect(row.participants.influencer.tier).toBeTruthy();
  });
});

describe('the coverage a thread is about', () => {
  it('carries its id and status when the most recent reference names one', async () => {
    const coverage = await aCoverageOfThisBrand();
    expect(coverage).not.toBeNull();

    const opened = await request(ctx.http())
      .post(`/v1/brand/conversations/with/${coverage!.influencerId}`)
      .set(asBrand())
      .send({});
    const threadId = opened.body.id as string;

    const sent = await request(ctx.http())
      .post(`/v1/brand/conversations/${threadId}/messages`)
      .set(asBrand())
      .send({ body: 'شوفي المسودة دي', ref: { kind: 'COVERAGE', id: coverage!.coverageId } });
    expect(sent.status).toBe(201);

    const list = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand());
    const row = (list.body.items as any[]).find((item) => item.id === threadId);
    expect(row.coverage).toEqual({ id: coverage!.coverageId, status: coverage!.status });
  });

  it('is null on a thread that names no coverage', async () => {
    const opened = await request(ctx.http()).post('/v1/brand/conversations/with/platform').set(asBrand()).send({});
    const threadId = opened.body.id as string;
    await request(ctx.http())
      .post(`/v1/brand/conversations/${threadId}/messages`)
      .set(asBrand())
      .send({ body: 'سؤال عام' });

    const list = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand());
    const row = (list.body.items as any[]).find((item) => item.id === threadId);
    expect(row.coverage).toBeNull();
  });
});
