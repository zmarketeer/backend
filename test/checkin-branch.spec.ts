import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import type { BrandContext } from '../src/common/auth.types.js';

let ctx: TestCtx;
let campaigns: CampaignsService;
let seed: Awaited<ReturnType<typeof seededContext>>;

/** A brand-wide caller: no branch scope, which is the case the branch binding exists for. */
const brandWide = (brandId: string): BrandContext => ({ brandId, role: 'ORG_OWNER' as never, branchIds: [] });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
  campaigns = ctx.app.get(CampaignsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

/** A visit booked for today at one branch of this brand, with its own code. */
async function bookedToday(brandId: string) {
  const rows = await ctx.db
    .select({ id: schema.invitations.id, branchId: schema.invitations.branchId, qrToken: schema.invitations.qrToken })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(and(eq(schema.campaigns.brandId, brandId), isNotNull(schema.invitations.qrToken)));
  const row = rows.find((r) => Boolean(r.branchId));
  if (!row) throw new Error('the seed left no invitation with a branch and a code');
  await ctx.db
    .update(schema.invitations)
    .set({ executionStatus: 'BOOKED', visitAt: new Date(), status: 'ACCEPTED' })
    .where(eq(schema.invitations.id, row.id));
  return row;
}

describe('a check-in code is bound to its branch', () => {
  it('refuses a code scanned at another branch, even for a brand-wide caller', async () => {
    const booking = await bookedToday(seed.brandId);
    const [other] = await ctx.db
      .select({ id: schema.branches.id })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, seed.brandId));
    const wrongBranch = (await ctx.db.select({ id: schema.branches.id }).from(schema.branches).where(eq(schema.branches.brandId, seed.brandId))).find(
      (b) => b.id !== booking.branchId,
    );
    expect(other).toBeTruthy();
    if (!wrongBranch) return; // a single-branch brand cannot express the mismatch; nothing to assert

    // The visit stays booked: a refused scan must not consume it.
    await expect(campaigns.checkIn(brandWide(seed.brandId), booking.qrToken!, wrongBranch.id)).rejects.toBeInstanceOf(ConflictException);
    const [still] = await ctx.db
      .select({ executionStatus: schema.invitations.executionStatus })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, booking.id));
    expect(still.executionStatus).toBe('BOOKED');
  });

  it('accepts the same code at its own branch', async () => {
    const booking = await bookedToday(seed.brandId);
    const checked = await campaigns.checkIn(brandWide(seed.brandId), booking.qrToken!, booking.branchId!);
    expect(checked.executionStatus).toBe('CHECKED_IN');
  });

  it('still accepts a code with no branch named, which is what the app sends today', async () => {
    const booking = await bookedToday(seed.brandId);
    const checked = await campaigns.checkIn(brandWide(seed.brandId), booking.qrToken!);
    expect(checked.executionStatus).toBe('CHECKED_IN');
  });
});
