import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { sweepNoShows } from '../src/worker/handlers.js';
import { instantInZone } from '../src/common/local-day.js';
import { OCCUPYING_EXECUTION } from '../src/modules/campaigns/state.js';

let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

/** A booked invitation on a branch of a country we know, so the day boundary is the branch's own. */
async function booked(country: string, visitAt: Date, executionStatus: 'BOOKED' | 'CHECKED_IN' = 'BOOKED') {
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.countryCode, country));
  const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.branchId, branch.id));
  await ctx.db
    .update(schema.invitations)
    .set({ status: 'COMPLETED', executionStatus, visitAt, checkedInAt: executionStatus === 'CHECKED_IN' ? visitAt : null })
    .where(eq(schema.invitations.id, invitation.id));
  return invitation.id;
}

const read = async (id: string) => (await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, id)))[0];

describe('the no-show sweep', () => {
  it('marks a booked visit whose day has ended, and leaves the agreement alone', async () => {
    const id = await booked('EG', instantInZone({ countryCode: 'EG', daysFromNow: -1, hour: 16, minute: 30 }));
    const result = await sweepNoShows(ctx.db);
    expect(result.noShow).toBeGreaterThanOrEqual(1);
    const row = await read(id);
    // The deal was agreed and the visit did not happen: the two axes end differently on purpose.
    expect(row.executionStatus).toBe('NO_SHOW');
    expect(row.status).toBe('COMPLETED');
  });

  it('leaves a visit that is still ahead today alone', async () => {
    // Earlier today on the branch's clock, which is not the same as a day that has ended.
    const id = await booked('SA', instantInZone({ countryCode: 'SA', daysFromNow: 0, hour: 0, minute: 5 }));
    await sweepNoShows(ctx.db);
    expect((await read(id)).executionStatus).toBe('BOOKED');
  });

  /**
   * The grace period is a setting with a zero default, so the two things to prove are that zero
   * reproduces the rule exactly and that a non-zero value actually holds the sweep back.
   */
  it('holds the sweep back for the grace period the platform sets, and not a moment longer', async () => {
    // Yesterday's visit, so its day ended last night on the branch's clock.
    const id = await booked('EG', instantInZone({ countryCode: 'EG', daysFromNow: -1, hour: 16, minute: 30 }));
    // Forty-eight hours of grace means yesterday's visit is not a no-show yet.
    await sweepNoShows(ctx.db, new Date(), 48);
    expect((await read(id)).executionStatus).toBe('BOOKED');
    // With the shipped default of zero it is, which is the rule as it has always stood.
    await sweepNoShows(ctx.db, new Date(), 0);
    expect((await read(id)).executionStatus).toBe('NO_SHOW');
  });

  it('never touches a visit that was checked in', async () => {
    const id = await booked('EG', instantInZone({ countryCode: 'EG', daysFromNow: -2, hour: 17, minute: 0 }), 'CHECKED_IN');
    await sweepNoShows(ctx.db);
    expect((await read(id)).executionStatus).toBe('CHECKED_IN');
  });

  it('is idempotent: a second pass finds nothing to change', async () => {
    await booked('EG', instantInZone({ countryCode: 'EG', daysFromNow: -3, hour: 16, minute: 0 }));
    await sweepNoShows(ctx.db);
    const second = await sweepNoShows(ctx.db);
    expect(second.noShow).toBe(0);
  });

  it('gives the slot back: a no-show is not an occupying execution state', async () => {
    expect(OCCUPYING_EXECUTION).not.toContain('NO_SHOW');
  });
});
