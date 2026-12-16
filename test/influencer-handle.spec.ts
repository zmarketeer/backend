import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { resolveHandle } from '../src/modules/influencers/influencers.service.js';

/**
 * The handle the card draws under the name.
 *
 * `influencer_accounts.handle` has always been stored, per platform, with a status: `VERIFIED` once the
 * platform has proven the handle is hers, `PENDING` while it is only what she typed. No advertiser-facing
 * read saw a PENDING row, and that has to stay true for the handle for the same reason it is true for the
 * avatar - a handle nobody checked is not a fact about her yet.
 *
 * The card takes the handle from the same account it takes the picture from, so a card cannot show one
 * channel's face and another channel's name.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

async function influencerWith(
  name: string,
  accounts: {
    platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK' | 'TIKTOK' | 'X' | 'SNAPCHAT';
    handle: string;
    status?: 'VERIFIED' | 'PENDING';
  }[],
) {
  const [row] = await ctx.db
    .insert(schema.influencers)
    .values({
      displayName: name,
      countryCode: 'EG',
      city: 'القاهرة',
      credibilityScore: 50,
      categories: ['fashion'],
      isVisible: true,
      approvalStatus: 'APPROVED',
    })
    .returning({ id: schema.influencers.id });
  for (const account of accounts) {
    await ctx.db.insert(schema.influencerAccounts).values({
      influencerId: row.id,
      platform: account.platform,
      handle: account.handle,
      followers: 1000,
      engagementRate: 2,
      ...(account.status ? { status: account.status } : {}),
    });
  }
  return row.id;
}

const cardOf = async (id: string) => {
  const res = await request(ctx.http()).get(`/v1/brand/influencers/${id}`).set(h());
  expect(res.status).toBe(200);
  return res.body;
};

describe('resolveHandle, on its own', () => {
  // The detail read already asks the database for VERIFIED accounts only, so an end-to-end case cannot
  // prove this function's own filter: the PENDING row never reaches it. These cases hand it the rows
  // directly, which is the only way to pin the rule the function exists for.
  it('skips a PENDING account even when it ranks first', () => {
    expect(
      resolveHandle([
        { platform: 'YOUTUBE', handle: 'yt_pending', status: 'PENDING' },
        { platform: 'INSTAGRAM', handle: 'ig_verified', status: 'VERIFIED' },
      ]),
    ).toBe('ig_verified');
  });

  it('is null when nothing is verified', () => {
    expect(resolveHandle([{ platform: 'TIKTOK', handle: 'tt_pending', status: 'PENDING' }])).toBeNull();
  });

  it('is null with no accounts at all', () => {
    expect(resolveHandle([])).toBeNull();
  });
});

describe('the handle on the influencer card', () => {
  it('comes from the highest-ranked verified account, the same one the picture comes from', async () => {
    const id = await influencerWith('صاحبة حسابين', [
      { platform: 'INSTAGRAM', handle: 'ig_handle_1' },
      { platform: 'YOUTUBE', handle: 'yt_handle_1' },
    ]);
    // YouTube outranks Instagram in the product order, so both the handle and the picture name YouTube.
    expect((await cardOf(id)).handle).toBe('yt_handle_1');
  });

  it('never shows a handle from a PENDING account, however highly ranked', async () => {
    const id = await influencerWith('حساب غير مؤكد', [
      // YouTube would win the order, but nobody has verified it, so it must not reach a brand.
      { platform: 'YOUTUBE', handle: 'yt_pending_1', status: 'PENDING' },
      { platform: 'INSTAGRAM', handle: 'ig_verified_1' },
    ]);
    expect((await cardOf(id)).handle).toBe('ig_verified_1');
  });

  it('is null when every account is still PENDING, so the portal draws the name alone', async () => {
    const id = await influencerWith('بلا حساب مؤكد', [
      { platform: 'TIKTOK', handle: 'tt_pending_1', status: 'PENDING' },
      { platform: 'X', handle: 'x_pending_1', status: 'PENDING' },
    ]);
    expect((await cardOf(id)).handle).toBeNull();
  });

  it('is null when she has no linked account at all', async () => {
    const id = await influencerWith('بلا حسابات', []);
    expect((await cardOf(id)).handle).toBeNull();
  });

  it('travels on the discovery row too, because both screens draw the same card', async () => {
    const id = await influencerWith('ظاهرة في الاكتشاف', [{ platform: 'FACEBOOK', handle: 'fb_handle_1' }]);
    const res = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(h())
      .send({ pageSize: 100, filter: { type: 'condition', field: 'followers', op: 'gte', value: 0 } } as never);
    expect(res.status).toBe(201);
    const row = res.body.items.find((item: { id: string }) => item.id === id);
    expect(row.handle).toBe('fb_handle_1');
  });
});

/**
 * The side doors, checked rather than assumed.
 *
 * A rule that holds on the card but leaks somewhere else is not a rule. There are three places a person's
 * name can leave a screen without the card: the campaign's queued selection and invitee list, a file that
 * leaves the product, and a notification. The selection reads the same projection the card does, so it
 * inherits the rule; the other two carry no handle at all - the only CSV in the product is the
 * organizations export, and notifications carry `influencerName` from the display name - so there is
 * nothing there to leak. This pins the first, and the two absences are recorded here so the next person
 * adding an export or a notification knows the rule before they add a handle to one.
 */
describe('the handle on a campaign\'s queued selection', () => {
  const campaignWith = async (influencerId: string) => {
    const [campaign] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: seed.brandId, name: `handle ${Math.random()}`, status: 'DRAFT', currency: 'EGP', budget: 50_000 })
      .returning({ id: schema.campaigns.id });
    // A selection needs somewhere to send her: the campaign's own branches.
    await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId: seed.branchIds[0]! });
    const put = await request(ctx.http())
      .put(`/v1/brand/campaigns/${campaign.id}/invitees`)
      .set(h())
      .send({ invitees: [{ influencerId }] } as never);
    expect(put.status).toBe(200);
    return campaign.id;
  };

  const inviteeRow = async (campaignId: string, influencerId: string) => {
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/invitees`).set(h());
    expect(res.status).toBe(200);
    return (res.body.items as { influencerId: string; handle: string | null }[]).find((row) => row.influencerId === influencerId)!;
  };

  it('carries the same verified-only handle the card does', async () => {
    const id = await influencerWith('مختارة في الحملة', [
      { platform: 'YOUTUBE', handle: 'yt_pending_pick', status: 'PENDING' },
      { platform: 'INSTAGRAM', handle: 'ig_verified_pick' },
    ]);
    const campaignId = await campaignWith(id);
    // Same rule, same account as the card: the pending YouTube handle does not reach the brand here either.
    expect((await inviteeRow(campaignId, id)).handle).toBe('ig_verified_pick');
    expect((await cardOf(id)).handle).toBe('ig_verified_pick');
  });

  it('is null in the selection when nothing is verified', async () => {
    const id = await influencerWith('مختارة بلا تأكيد', [{ platform: 'TIKTOK', handle: 'tt_pending_pick', status: 'PENDING' }]);
    const campaignId = await campaignWith(id);
    expect((await inviteeRow(campaignId, id)).handle).toBeNull();
  });
});
