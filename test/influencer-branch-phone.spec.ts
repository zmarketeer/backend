import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The branch's number is hers once there is a visit to attend, and not before.
 *
 * The screen promises «تظهر أرقام التواصل المباشر مع الفرع بعد تأكيد الحجز وقبول العرض», and the promise is the
 * condition rather than a caption: the number exists so she can reach the branch on the day, and it is not a number
 * she may read while she is deciding whether to accept. So the gate is the offer agreed *and* a visit booked - an
 * accepted offer with no booking has no visit, and a pending one has not been accepted.
 *
 * The value is gated at the source, not by a flag the caller checks: a reader that forgot the flag would be handed a
 * null rather than a number.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const asHer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });
const PHONE = '+201234567890';

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  // The number the branch is reachable on. The column is nullable, so a branch without one answers null anyway.
  await ctx.db.update(schema.branches).set({ phone: PHONE }).where(eq(schema.branches.id, seed.branchIds[0]));
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

/** The invitation the seed left for this influencer on this brand, at whatever state the test needs. */
async function invitationIn(status: 'PENDING' | 'ACCEPTED' | 'COMPLETED', visitAt: Date | null) {
  const [row] = await ctx.db
    .select({ id: schema.invitations.id })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(and(eq(schema.campaigns.brandId, seed.brandId), eq(schema.invitations.influencerId, seed.influencerProfileId)))
    .limit(1);
  expect(row, 'the seed left no invitation for this influencer on this brand').toBeDefined();
  await ctx.db.update(schema.invitations).set({ status, visitAt }).where(eq(schema.invitations.id, row!.id));
  return row!.id;
}

const detail = (id: string) => request(ctx.http()).get(`/v1/influencer/invitations/${id}`).set(asHer());

describe('the branch number on her invitation', () => {
  it('is withheld while the offer is still pending', async () => {
    const id = await invitationIn('PENDING', new Date(Date.now() + 86_400_000));
    const res = await detail(id);
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.branch).toBeTruthy();
    expect(res.body.branch.phone).toBeNull();
    expect(res.body.branchPhone).toBeNull();
  });

  it('is withheld for an accepted offer with no booking, because there is no visit to attend', async () => {
    const id = await invitationIn('ACCEPTED', null);
    const res = await detail(id);
    expect(res.status).toBe(200);
    expect(res.body.branch.phone).toBeNull();
  });

  it('is answered once the offer is agreed and a visit is booked', async () => {
    const id = await invitationIn('COMPLETED', new Date(Date.now() + 86_400_000));
    const res = await detail(id);
    expect(res.status).toBe(200);
    expect(res.body.branch.phone).toBe(PHONE);
    expect(res.body.branchPhone).toBe(PHONE);
  });

  it('is answered for a booked visit she has accepted, not only for one already completed', async () => {
    const id = await invitationIn('ACCEPTED', new Date(Date.now() + 2 * 86_400_000));
    const res = await detail(id);
    expect(res.status).toBe(200);
    expect(res.body.branch.phone).toBe(PHONE);
  });
});
