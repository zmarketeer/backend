import { eq } from 'drizzle-orm';
import { BadRequestException, ConflictException } from '@nestjs/common';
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

  it('accepts only the deliverables the invitation asked for', async () => {
    // A campaign can ask for a Reel and three Stories. The invitation carries that list, and a coverage has to
    // answer one of those keys: a Post filed against a Reel-only invitation would read as the piece delivered.
    const invitation = await freshInvitation(4);
    await ctx.db
      .update(schema.invitations)
      .set({
        deliverables: [
          { key: 'INSTAGRAM:REEL', platform: 'INSTAGRAM', format: 'REEL', quantity: 1 },
          { key: 'INSTAGRAM:STORY', platform: 'INSTAGRAM', format: 'STORY', quantity: 3 },
        ],
      })
      .where(eq(schema.invitations.id, invitation.id));

    await expect(
      coverages.submit(invitation.influencerId, invitation.id, { platform: 'INSTAGRAM', format: 'POST', url: 'https://example.com/post' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const reel = await coverages.submit(invitation.influencerId, invitation.id, {
      platform: 'INSTAGRAM',
      format: 'REEL',
      url: 'https://example.com/reel',
    });
    expect(reel.deliverableKey).toBe('INSTAGRAM:REEL');

    // The fixture is shared, so the ask is cleared before the next case reads the same invitation.
    await ctx.db.update(schema.invitations).set({ deliverables: null }).where(eq(schema.invitations.id, invitation.id));
  });

  it('does not close on one of three stories, and closes when every slot is approved', async () => {
    // Three Stories are three slots, because a resubmission replaces the row it supersedes: the count has to
    // live in the key or three rows with one key could never exist. The gate counts slots, not rows.
    const invitation = await freshInvitation(5);
    await ctx.db
      .update(schema.invitations)
      .set({ deliverables: [{ key: 'INSTAGRAM:STORY', platform: 'INSTAGRAM', format: 'STORY', quantity: 3 }] })
      .where(eq(schema.invitations.id, invitation.id));

    const keys = ['INSTAGRAM:STORY#1', 'INSTAGRAM:STORY#2', 'INSTAGRAM:STORY#3'];
    try {
    for (const [index, key] of keys.entries()) {
      const row = await coverages.submit(invitation.influencerId, invitation.id, {
        platform: 'INSTAGRAM',
        format: 'STORY',
        url: `https://example.com/story-${index + 1}`,
        deliverableKey: key,
      });
      await coverages.review(brand, row.id, { status: 'APPROVED' });
      const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
      if (index < keys.length - 1) {
        // One or two approved stories is not the three the campaign asked for.
        expect(after.executionStatus).toBe('CONTENT_SUBMITTED');
      } else {
        expect(after.executionStatus).toBe('CONTENT_APPROVED');
      }
    }
    } finally {
      // The fixture is shared: an invitation left asking for three stories would make every later case's
      // single-deliverable submission fail the slot check for a reason that has nothing to do with it.
      await ctx.db.update(schema.invitations).set({ deliverables: null }).where(eq(schema.invitations.id, invitation.id));
    }
  });

  it('answers the invitation\'s only deliverable of its platform and format when the coverage names no key', async () => {
    // A campaign that owes one Story and one Reel on Instagram needs no key from her app: filing a Story
    // answers the Story and filing a Reel answers the Reel. Before this, the check demanded the brand's own
    // key echoed back, so a coverage of work the campaign had asked for was refused unless the two strings
    // happened to match, and the only way to pass was to invent a key nobody had asked for.
    const invitation = await freshInvitation(6);
    await ctx.db
      .update(schema.invitations)
      .set({
        // Written the way a brand types it, in lower case, while her app sends the enum's upper case.
        deliverables: [
          { key: 'story', platform: 'instagram', format: 'story', quantity: 1 },
          { key: 'reel', platform: 'instagram', format: 'reel', quantity: 1 },
        ],
      })
      .where(eq(schema.invitations.id, invitation.id));
    try {
      const filed = await coverages.submit(invitation.influencerId, invitation.id, {
        platform: 'INSTAGRAM',
        format: 'STORY',
        url: 'https://example.com/answered-by-format',
      });
      expect(filed.deliverableKey).toBe('story');

      const second = await coverages.submit(invitation.influencerId, invitation.id, {
        platform: 'INSTAGRAM',
        format: 'REEL',
        url: 'https://example.com/answered-by-format-reel',
      });
      expect(second.deliverableKey).toBe('reel');
    } finally {
      await ctx.db.update(schema.invitations).set({ deliverables: null }).where(eq(schema.invitations.id, invitation.id));
    }
  });

  it('still refuses a coverage of something the invitation never asked for', async () => {
    // The counterpart of the case above: matching by format is not a hole. Nothing in the ask is a Post, so a
    // Post is refused by the sentence that names what was asked.
    const invitation = await freshInvitation(7);
    await ctx.db
      .update(schema.invitations)
      .set({ deliverables: [{ key: 'story', platform: 'INSTAGRAM', format: 'STORY', quantity: 1 }] })
      .where(eq(schema.invitations.id, invitation.id));
    try {
      await expect(
        coverages.submit(invitation.influencerId, invitation.id, { platform: 'INSTAGRAM', format: 'POST', url: 'https://example.com/post' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    } finally {
      await ctx.db.update(schema.invitations).set({ deliverables: null }).where(eq(schema.invitations.id, invitation.id));
    }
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

  /**
   * The queue has to tell the brand which row is history, so the screen can mute it instead of
   * offering a review on a row the review endpoint refuses. The queue route answers it, because the
   * screen and the report table both page through it.
   */
  it('marks the replaced row in the brand queue, not the one that replaced it', async () => {
    const invitation = await freshInvitation(5);
    const first = await coverages.submit(invitation.influencerId, invitation.id, story);
    await coverages.review(brand, first.id, { status: 'REJECTED', feedback: 'Wrong account' });
    const second = await coverages.submit(invitation.influencerId, invitation.id, story);

    const page = await coverages.hubPage(brand, { page: 1, pageSize: 100 });
    const paged = new Map(page.items.map((row) => [row.id, row.superseded]));
    expect(paged.get(first.id)).toBe(true);
    expect(paged.get(second.id)).toBe(false);
  });
});

/**
 * The platform moderating a coverage is the same decision as the brand's, so it runs through the same
 * method: the same guards and the same chain that completes the invitation. Before this, the platform
 * path was a raw update, which approved content without ever advancing the campaign and without
 * recording who decided.
 */
describe('the platform deciding a coverage', () => {
  const platformUserId = async () => {
    const [row] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.role, 'PLATFORM_ADMIN')).limit(1);
    if (!row) throw new Error('the seed left no platform admin');
    return row.id;
  };

  it('advances the invitation exactly as a brand approval does', async () => {
    const invitation = await freshInvitation(6);
    const row = await coverages.submit(invitation.influencerId, invitation.id, story);
    const decided = await coverages.reviewAsPlatform(row.id, { status: 'APPROVED' }, await platformUserId());
    expect(decided.status).toBe('APPROVED');
    expect(await execution(invitation.id)).toBe('CONTENT_APPROVED');
  });

  it('records who decided as a kind, and the person when the request carried one', async () => {
    const platformDecisionInvitation = await freshInvitation(7);
    const platformRow = await coverages.submit(platformDecisionInvitation.influencerId, platformDecisionInvitation.id, story);
    const byPlatform = await coverages.reviewAsPlatform(platformRow.id, { status: 'APPROVED' }, await platformUserId());
    expect(byPlatform.deciderKind).toBe('PLATFORM');
    expect(byPlatform.reviewedBy).toBe(await platformUserId());

    const brandDecisionInvitation = await freshInvitation(8);
    const brandRow = await coverages.submit(brandDecisionInvitation.influencerId, brandDecisionInvitation.id, story);
    // No user id passed: the kind still says the brand decided, and the missing identity is its own
    // fact rather than being read as "no decision" or as somebody else's.
    const byBrand = await coverages.review(brand, brandRow.id, { status: 'APPROVED' });
    expect(byBrand.deciderKind).toBe('BRAND');
    expect(byBrand.reviewedBy).toBeNull();
  });

  it('refuses a replaced row on the platform path too', async () => {
    const invitation = await freshInvitation(9);
    const first = await coverages.submit(invitation.influencerId, invitation.id, story);
    await coverages.review(brand, first.id, { status: 'REVISION_REQUESTED', feedback: 'Add the branch tag' });
    await coverages.submit(invitation.influencerId, invitation.id, story);
    await expect(coverages.reviewAsPlatform(first.id, { status: 'APPROVED' }, await platformUserId())).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('what a decision has to say', () => {
  it('takes a revision request without words and refuses a rejection without a reason', async () => {
    const invitation = await freshInvitation(10);
    const row = await coverages.submit(invitation.influencerId, invitation.id, story);
    const revision = await coverages.review(brand, row.id, { status: 'REVISION_REQUESTED' });
    expect(revision.status).toBe('REVISION_REQUESTED');

    const second = await freshInvitation(11);
    const other = await coverages.submit(second.influencerId, second.id, story);
    await expect(coverages.review(brand, other.id, { status: 'REJECTED' })).rejects.toBeTruthy();
  });
});
