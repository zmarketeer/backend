import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The organization screen's commercial fields: the client's registration number, the staff account that
 * looks after them, what they have spent, and how their brands grew around their campaigns.
 *
 * Two of the four are stored and two are computed, and the tests say which is which: a stored field is
 * written through the patch and read back, a computed one is asserted to be a shape rather than a
 * number, because a number here would be a fixture pretending to be a calculation.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let orgId: string;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.ownerUserId, owner.id));
  orgId = org.id;
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the organization read', () => {
  it('returns the commercial fields, empty where nobody has filled them', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/organizations/${orgId}`).set(admin());
    expect(res.status).toBe(200);
    // Stored, and null rather than an empty string: nobody has entered one yet.
    expect(res.body.commercialRegister).toBeNull();
    expect(res.body.accountManager).toBeNull();
    // Computed from settlement rows, one row per currency and never a single total.
    expect(Array.isArray(res.body.totalSpend)).toBe(true);
    for (const row of res.body.totalSpend) {
      expect(row.currency).toMatch(/^[A-Z]{3}$/);
      expect(typeof row.amount).toBe('number');
      expect(typeof row.paid).toBe('number');
    }
    // Computed from brand snapshots. Null is a state: no campaign has both readings yet.
    if (res.body.brandGrowth !== null) {
      expect(Object.keys(res.body.brandGrowth).sort()).toEqual(['afterAvg', 'beforeAvg', 'campaigns', 'deltaAvg']);
    }
  });

  it('stores the registration number and the account manager, and reads them back', async () => {
    const [staff] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
    const patch = await request(ctx.http())
      .patch(`/v1/admin/organizations/${orgId}`)
      .set(admin())
      .send({ commercialRegister: '  CR-2026-00123 ', accountManagerUserId: staff.id });
    expect(patch.status).toBe(200);
    // Trimmed on the way in, so a copy-pasted number does not carry spaces into a screen.
    expect(patch.body.commercialRegister).toBe('CR-2026-00123');
    expect(patch.body.accountManager.id).toBe(staff.id);

    const read = await request(ctx.http()).get(`/v1/admin/organizations/${orgId}`).set(admin());
    expect(read.body.commercialRegister).toBe('CR-2026-00123');
    expect(read.body.accountManager.email).toBe('admin@zmarketeer.com');
  });

  it('refuses an account manager who is not an account, and an empty patch', async () => {
    const unknown = await request(ctx.http())
      .patch(`/v1/admin/organizations/${orgId}`)
      .set(admin())
      .send({ accountManagerUserId: '00000000-0000-4000-8000-000000000000' });
    expect(unknown.status).toBe(400);

    const empty = await request(ctx.http()).patch(`/v1/admin/organizations/${orgId}`).set(admin()).send({});
    expect(empty.status).toBe(400);
  });

  it('clears a stored field with an explicit null', async () => {
    const cleared = await request(ctx.http())
      .patch(`/v1/admin/organizations/${orgId}`)
      .set(admin())
      .send({ commercialRegister: null, accountManagerUserId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.commercialRegister).toBeNull();
    expect(cleared.body.accountManager).toBeNull();
  });
});
