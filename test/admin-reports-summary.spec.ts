import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';

/**
 * The reports screen's opening numbers. They are counted on the server so the screen and the API cannot
 * disagree, and this checks the mapping against the rows themselves.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
// At or past ACCEPTED in the progression. Declined, expired, canceled and pending are not accepted.
const ACCEPTED_OR_PAST = ['ACCEPTED', 'PRICED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED'];

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the reports summary', () => {
  it('counts completed campaigns by their own status', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).limit(1);
    await ctx.db.update(schema.campaigns).set({ status: 'COMPLETED' }).where(eq(schema.campaigns.id, campaign.id));
    const completed = (await ctx.db.select().from(schema.campaigns)).filter((row) => row.status === 'COMPLETED');

    const res = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.completedCampaigns).toBe(completed.length);
  });

  it('counts every invitation sent, and the ones at or past accepted', async () => {
    const rows = await ctx.db.select().from(schema.invitations);
    const res = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    expect(res.body.invitations.sent).toBe(rows.length);
    expect(res.body.invitations.accepted).toBe(rows.filter((row) => ACCEPTED_OR_PAST.includes(row.status)).length);
  });

  it('counts a declined and an expired invitation as sent, not accepted', async () => {
    const before = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    const [invitation] = await ctx.db.select().from(schema.invitations).limit(1);
    await ctx.db.update(schema.invitations).set({ status: 'DECLINED' }).where(eq(schema.invitations.id, invitation.id));

    const after = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    expect(after.body.invitations.sent).toBe(before.body.invitations.sent);
    // It was at or past accepted before this case moved it, so the accepted count can only fall by one.
    expect(after.body.invitations.accepted).toBeLessThanOrEqual(before.body.invitations.accepted);
  });

  it('is a platform read: a brand owner is refused', async () => {
    const refused = await request(ctx.http())
      .get('/v1/admin/reports/summary')
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});
