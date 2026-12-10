import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let organizationId: string;
let adminUserId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
  const [org] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
  organizationId = org.id;
  const [admin] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.role, 'PLATFORM_ADMIN')).limit(1);
  adminUserId = admin.id;
}, 60000);

afterAll(async () => {
  await ctx.close();
});

/**
 * The database's own words for a refusal. Drizzle wraps a driver error in "Failed query: ..." and puts
 * the constraint or the trigger's message on the cause, so a test that reads only `message` cannot tell
 * a check constraint from a missing column.
 */
async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error: any) {
    const parts = [error?.message, error?.cause?.message, error?.cause?.detail, error?.cause?.constraint].filter(Boolean);
    return parts.join(' | ');
  }
  throw new Error('expected the database to refuse, and it did not');
}

const row = (over: Record<string, unknown> = {}) => ({
  scope: 'PLATFORM' as const,
  actorKind: 'USER' as const,
  actorUserId: adminUserId,
  action: 'PAYMENT_APPROVED',
  subjectKind: 'PAYMENT',
  subjectId: '00000000-0000-4000-8000-000000000001',
  ...over,
});

describe('the audit record', () => {
  it('writes a platform row, and a brand row only when it names its organization', async () => {
    const [written] = await ctx.db.insert(schema.auditEvents).values(row()).returning();
    expect(written.action).toBe('PAYMENT_APPROVED');
    expect(written.metadata).toEqual({});

    const [brand] = await ctx.db
      .insert(schema.auditEvents)
      .values(row({ scope: 'BRAND', organizationId, action: 'BRANCH_UPDATED', subjectKind: 'BRANCH' }))
      .returning();
    expect(brand.organizationId).toBe(organizationId);

    // A brand row with no organization belongs to nobody, so nobody may read it: refused at the table.
    const unowned = await refusal(ctx.db.insert(schema.auditEvents).values(row({ scope: 'BRAND' })));
    expect(unowned).toContain('audit_events_brand_has_org');
  });

  it('keeps the actor whole: a person has an id, the system has none', async () => {
    const [system] = await ctx.db
      .insert(schema.auditEvents)
      .values(row({ actorKind: 'SYSTEM', actorUserId: null, action: 'NO_SHOW_SWEEP', subjectKind: 'INVITATION' }))
      .returning();
    expect(system.actorUserId).toBeNull();

    const personWithoutId = await refusal(ctx.db.insert(schema.auditEvents).values(row({ actorKind: 'USER', actorUserId: null })));
    expect(personWithoutId).toContain('audit_events_actor_is_whole');
    const systemWithId = await refusal(ctx.db.insert(schema.auditEvents).values(row({ actorKind: 'SYSTEM' })));
    expect(systemWithId).toContain('audit_events_actor_is_whole');
  });

  it('refuses to change or remove a row that was already written', async () => {
    const [written] = await ctx.db.insert(schema.auditEvents).values(row({ action: 'SETTINGS_CHANGED' })).returning();

    const changed = await refusal(
      ctx.db.update(schema.auditEvents).set({ action: 'PAYMENT_REJECTED' }).where(eq(schema.auditEvents.id, written.id)),
    );
    expect(changed).toContain('audit_events is append-only: UPDATE is refused');
    const removed = await refusal(ctx.db.delete(schema.auditEvents).where(eq(schema.auditEvents.id, written.id)));
    expect(removed).toContain('audit_events is append-only: DELETE is refused');

    // And the row is still exactly what was written.
    const [again] = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.id, written.id));
    expect(again.action).toBe('SETTINGS_CHANGED');
  });
});

describe('reading the audit trail', () => {
  const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
  const brand = () => headers(seed.ownerToken, seed.brandId);
  const otherBrand = () => headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);

  let seed: Awaited<ReturnType<typeof seededContext>>;

  beforeAll(async () => {
    seed = await seededContext(ctx);
  }, 120000);

  it('gives the platform every row, newest first, with the filters applied', async () => {
    const mine = `PROBE_${Date.now()}`;
    await ctx.db.insert(schema.auditEvents).values(row({ action: mine, subjectKind: 'CAMPAIGN' }));
    const page = await request(ctx.http()).get(`/v1/admin/audit-events?action=${mine}`).set(admin());
    expect(page.status).toBe(200);
    expect(page.body.total).toBe(1);
    expect(page.body.items[0].action).toBe(mine);
    expect(page.body.items[0].scope).toBe('PLATFORM');
  });

  it('gives a brand only its own rows, and never another brand\'s', async () => {
    const marker = `PROBE_BRAND_${Date.now()}`;
    const [nileOrg] = await ctx.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, seed.brandId));
    const [glowOrg] = await ctx.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, seed.mixedCurrencyBrandId));
    await ctx.db.insert(schema.auditEvents).values([
      row({ scope: 'BRAND', organizationId: nileOrg.organizationId, action: marker, subjectKind: 'CAMPAIGN' }),
      row({ scope: 'BRAND', organizationId: glowOrg.organizationId, action: marker, subjectKind: 'CAMPAIGN' }),
    ]);

    const own = await request(ctx.http()).get(`/v1/brand/audit-events?action=${marker}`).set(brand());
    expect(own.status).toBe(200);
    expect(own.body.total).toBe(1);
    expect(own.body.items[0].organizationId).toBe(nileOrg.organizationId);

    // The other brand sees its own row and not this one, from the same query.
    const other = await request(ctx.http()).get(`/v1/brand/audit-events?action=${marker}`).set(otherBrand());
    expect(other.status).toBe(200);
    expect(other.body.items.every((item: { organizationId: string }) => item.organizationId === glowOrg.organizationId)).toBe(true);
  });

  it('does not let a brand ask for another organization by naming it in the query', async () => {
    const [glowOrg] = await ctx.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, seed.mixedCurrencyBrandId));
    const marker = `PROBE_ASK_${Date.now()}`;
    await ctx.db.insert(schema.auditEvents).values(
      row({ scope: 'BRAND', organizationId: glowOrg.organizationId, action: marker, subjectKind: 'CAMPAIGN' }),
    );
    const asked = await request(ctx.http())
      .get(`/v1/brand/audit-events?action=${marker}&organizationId=${glowOrg.organizationId}`)
      .set(brand());
    expect(asked.status).toBe(200);
    expect(asked.body.total).toBe(0);
  });

  it('refuses a brand user who is not an owner or manager, and refuses no session at all', async () => {
    const staff = await request(ctx.http()).get('/v1/brand/audit-events').set(headers(seed.staffToken, seed.brandId));
    expect([401, 403]).toContain(staff.status);
    const anonymous = await request(ctx.http()).get('/v1/admin/audit-events');
    expect(anonymous.status).toBe(401);
  });
});
