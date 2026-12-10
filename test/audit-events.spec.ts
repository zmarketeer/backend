import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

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
