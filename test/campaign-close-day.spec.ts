import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The auto-close reads a campaign's end day in the operating zone.
 *
 * `closeDueCampaigns` closes a campaign whose `endsOn` - a date in the operating zone's calendar - is behind
 * today, and it read today from the UTC day. Between midnight and two in the morning in Cairo the UTC day is
 * still yesterday, so a campaign that ended yesterday waited those two hours before closing and returning the
 * brand's unspent money. The close takes its clock as an argument, so the hour is stated: 23:30Z on the 19th is
 * half past one in the morning on the 20th in Cairo.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  campaigns = ctx.app.get(CampaignsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

const AT_HALF_PAST_ONE_IN_CAIRO = new Date('2026-12-19T23:30:00Z');

/** A live campaign of this brand ending on the given day. */
async function liveCampaignEnding(endsOn: string) {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `close-day-${Math.random().toString(36).slice(2, 8)}`,
      currency: 'EGP',
      budget: 100_000,
      status: 'ACTIVE',
      startsOn: '2026-11-01',
      endsOn,
    })
    .returning({ id: schema.campaigns.id });
  return campaign.id;
}

const statusOf = async (id: string) =>
  (await ctx.db.select({ status: schema.campaigns.status }).from(schema.campaigns).where(eq(schema.campaigns.id, id)))[0]!.status;

describe('a campaign whose end day has passed', () => {
  it('closes on the day after it ended, even while the UTC day is still that day', async () => {
    const ended = await liveCampaignEnding('2026-12-19');
    const result = await campaigns.closeDueCampaigns(AT_HALF_PAST_ONE_IN_CAIRO);
    expect(result.failed).toEqual([]);
    // The 19th is over in Cairo, so the campaign that ended on the 19th closes at half past one on the 20th.
    expect(result.closed).toContain(ended);
    expect(await statusOf(ended)).toBe('COMPLETED');
  });

  it('is left alone on its own end day, so a campaign is never closed early', async () => {
    const running = await liveCampaignEnding('2026-12-20');
    const result = await campaigns.closeDueCampaigns(AT_HALF_PAST_ONE_IN_CAIRO);
    // The 20th is today in Cairo: a campaign still runs through its own end day.
    expect(result.closed).not.toContain(running);
    expect(await statusOf(running)).toBe('ACTIVE');
  });
});
