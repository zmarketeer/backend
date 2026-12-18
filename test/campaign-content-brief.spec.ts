import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The campaign's written brief: what she must post, and the tags and handles that go with it.
 *
 * Authored on the campaign and read through the invitation rather than copied onto it. The deliverables one
 * field over are copied on purpose - they are what she agreed to - but a brief that is copied is a brief with
 * two versions the first time a brand fixes a typo.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);
const influencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 180000);
afterAll(async () => {
  await ctx.close();
});

const createCampaign = (overrides: Record<string, unknown> = {}) =>
  request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ name: 'Brief campaign', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, ...overrides });

describe('the campaign brief', () => {
  it('stores the instructions and the tags, stripping the sigils and dropping duplicates by meaning', async () => {
    const created = await createCampaign({
      contentInstructions: 'صوّري الريل في الفرع.\n\nاذكري المنتج في أول ٣ ثواني.',
      // The same tag twice with different casing, and one with the sigil: one tag, the brand's own casing kept.
      hashtags: ['#Summer', 'summer', 'Launch'],
      mentions: ['@nour', 'Nour', '@ '],
    });
    expect(created.status).toBe(201);

    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, created.body.id));
    expect(row.contentInstructions).toBe('صوّري الريل في الفرع.\n\nاذكري المنتج في أول ٣ ثواني.');
    // Stored without the sigil: comparing a stripped list is one operation instead of a parse in every reader.
    expect(row.hashtags).toEqual(['Summer', 'Launch']);
    expect(row.mentions).toEqual(['nour']);
  });

  it('answers them on the campaign read, so the brand edits what it wrote', async () => {
    const created = await createCampaign({ contentInstructions: 'بوست واحد', hashtags: ['#عيد'], mentions: ['@zmarketeer'] });
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.contentInstructions).toBe('بوست واحد');
    expect(detail.body.hashtags).toEqual(['عيد']);
    expect(detail.body.mentions).toEqual(['zmarketeer']);
  });

  it('answers them where she decides, on the invitation detail, without copying them onto the invitation', async () => {
    const created = await createCampaign({ contentInstructions: 'ريل ٣٠ ثانية', hashtags: ['#شتاء'], mentions: ['@nour'] });
    expect(created.status).toBe(201);
    // The invitation row is written directly: this spec is about what she reads, not about the invite rules.
    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: created.body.id, influencerId: seed.influencerProfileId, branchId: seed.branchIds[0], status: 'PENDING' })
      .returning();
    expect(invitation).toBeTruthy();

    // She reads it through the campaign, live: the invitation row has no copy of it at all.
    const detail = await request(ctx.http()).get(`/v1/influencer/invitations/${invitation.id}`).set(influencer());
    expect(detail.status).toBe(200);
    expect(detail.body.campaignInstructions).toBe('ريل ٣٠ ثانية');
    expect(detail.body.hashtags).toEqual(['شتاء']);
    expect(detail.body.mentions).toEqual(['nour']);

    // A brand that fixes a typo fixes it for everyone, including anyone added later - the point of not
    // copying it onto the invitation. The invitation row is untouched and her screen reads the new text.
    await ctx.db.update(schema.campaigns).set({ contentInstructions: 'ريل ٤٥ ثانية' }).where(eq(schema.campaigns.id, created.body.id));
    const reread = await request(ctx.http()).get(`/v1/influencer/invitations/${invitation.id}`).set(influencer());
    expect(reread.body.campaignInstructions).toBe('ريل ٤٥ ثانية');
    const [stillNotCopied] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(stillNotCopied).not.toHaveProperty('contentInstructions');
  });
});
