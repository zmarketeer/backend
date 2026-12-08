import { and, eq } from 'drizzle-orm';
import { ConflictException } from '@nestjs/common';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { CoveragesService } from '../src/modules/coverages/coverages.service.js';
import type { BrandContext } from '../src/common/auth.types.js';

let ctx: TestCtx;
let coverages: CoveragesService;
let brand: BrandContext;

beforeAll(async () => {
  ctx = await createTestApp();
  const seed = await seededContext(ctx);
  coverages = ctx.app.get(CoveragesService);
  brand = { brandId: seed.brandId, role: 'ORG_OWNER', branchIds: [] };
}, 240000);

afterAll(async () => {
  await ctx.close();
});

/**
 * An invitation of the seeded brand with nothing submitted on it yet, at the point where coverage can
 * arrive. Each case gets its own, so one case's decisions cannot decide another's.
 */
async function freshInvitation(index: number) {
  const rows = await ctx.db
    .select({ invitation: schema.invitations })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.campaigns.brandId, brand.brandId));
  const row = rows[index]?.invitation;
  if (!row) throw new Error('the seed left no invitation for this brand');
  await ctx.db.delete(schema.coverages).where(eq(schema.coverages.invitationId, row.id));
  await ctx.db
    .update(schema.invitations)
    .set({ executionStatus: 'CHECKED_IN' })
    .where(eq(schema.invitations.id, row.id));
  return row;
}

const story = { platform: 'INSTAGRAM' as const, format: 'STORY' as const, url: 'https://example.com/story' };

async function execution(invitationId: string) {
  const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
  return row.executionStatus;
}

describe('coverage deliverable identity', () => {
  it('records the row a resubmission replaces and keeps the one it answered', async () => {
    const invitation = await freshInvitation(0);
    const first = await coverages.submit(invitation.influencerId, invitation.id, story);
    await coverages.review(brand, first.id, { status: 'REVISION_REQUESTED', feedback: 'Add the branch tag' });

    const second = await coverages.submit(invitation.influencerId, invitation.id, story);
    expect(second.deliverableKey).toBe('INSTAGRAM:STORY');
    expect(second.supersedesId).toBe(first.id);

    const [kept] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, first.id));
    expect(kept.status).toBe('REVISION_REQUESTED');
  });

  it('refuses to replace a row the brand is still reading', async () => {
    const invitation = await freshInvitation(1);
    await coverages.submit(invitation.influencerId, invitation.id, story);
    await expect(coverages.submit(invitation.influencerId, invitation.id, story)).rejects.toBeInstanceOf(ConflictException);
  });

  it('publishes when the current row is approved after a rejection', async () => {
    const invitation = await freshInvitation(2);
    const first = await coverages.submit(invitation.influencerId, invitation.id, story);
    await coverages.review(brand, first.id, { status: 'REJECTED', feedback: 'Wrong account' });
    expect(await execution(invitation.id)).toBe('CONTENT_SUBMITTED');

    const second = await coverages.submit(invitation.influencerId, invitation.id, story);
    await coverages.review(brand, second.id, { status: 'APPROVED' });
    expect(await execution(invitation.id)).toBe('CONTENT_APPROVED');
  });

  it('waits for every current deliverable, not only the newest row', async () => {
    const invitation = await freshInvitation(3);
    const post = await coverages.submit(invitation.influencerId, invitation.id, { ...story, format: 'POST' });
    const second = await coverages.submit(invitation.influencerId, invitation.id, {
      ...story,
      format: 'POST',
      deliverableKey: 'INSTAGRAM:POST:2',
      url: 'https://example.com/second',
    });
    expect(second.deliverableKey).toBe('INSTAGRAM:POST:2');

    await coverages.review(brand, post.id, { status: 'APPROVED' });
    expect(await execution(invitation.id)).toBe('CONTENT_SUBMITTED');

    await coverages.review(brand, second.id, { status: 'APPROVED' });
    expect(await execution(invitation.id)).toBe('CONTENT_APPROVED');
  });

  it('refuses to decide a row a resubmission replaced', async () => {
    const invitation = await freshInvitation(4);
    const first = await coverages.submit(invitation.influencerId, invitation.id, story);
    await coverages.review(brand, first.id, { status: 'REJECTED', feedback: 'Wrong account' });
    await coverages.submit(invitation.influencerId, invitation.id, story);

    await expect(coverages.review(brand, first.id, { status: 'APPROVED' })).rejects.toBeInstanceOf(ConflictException);
    const [stillRejected] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, first.id));
    expect(stillRejected.status).toBe('REJECTED');
  });
});
