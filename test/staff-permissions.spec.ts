import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';
import { ALL_PERMISSIONS, PERMISSION_SCOPE } from '../src/common/permissions.js';

/**
 * Granting what a person may reach, per person.
 *
 * The column has existed since migration 0096 and nothing could write it, so the model was real and the
 * capability was not. These are the rules the write has to hold: the list is replaced rather than merged, an
 * unknown code is refused instead of stored and ignored, nobody can change their own list, and every change
 * leaves a row in the trail carrying the list before and after.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const uniq = () => Math.random().toString(36).slice(2, 8);

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

async function staffMember() {
  const email = `perm-${uniq()}@oktomart.com`;
  const res = await request(ctx.http())
    .post('/v1/admin/staff')
    .set(admin())
    .send({ fullName: 'موظف', email, role: 'PLATFORM_ADMIN', isActive: true });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

const put = (id: string, permissions: string[]) =>
  request(ctx.http()).put(`/v1/admin/users/${id}/permissions`).set(admin()).send({ permissions });

describe('setting what one account may reach', () => {
  it('grants a permission, and the staff list carries it', async () => {
    const id = await staffMember();
    const res = await put(id, [ALL_PERMISSIONS[0]!]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ id, permissions: [ALL_PERMISSIONS[0]!] });

    const list = await request(ctx.http()).get('/v1/admin/staff').set(admin());
    const row = (list.body.items as { id: string; permissions: string[] }[]).find((item) => item.id === id);
    expect(row?.permissions).toEqual([ALL_PERMISSIONS[0]!]);
  });

  it('replaces the list rather than adding to it, so the screen shows the truth and not a diff', async () => {
    const id = await staffMember();
    await put(id, [ALL_PERMISSIONS[0]!]);
    const res = await put(id, [ALL_PERMISSIONS[1]!]);
    expect(res.body.permissions).toEqual([ALL_PERMISSIONS[1]!]);
  });

  it('records the list before and after in the trail, so the question can be answered later', async () => {
    const id = await staffMember();
    await put(id, [ALL_PERMISSIONS[0]!]);
    await put(id, [ALL_PERMISSIONS[0]!, ALL_PERMISSIONS[1]!]);

    const events = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.subjectId, id));
    const changed = events.filter((event) => event.action === 'user.permissions.changed');
    expect(changed).toHaveLength(2);
    const latest = changed.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).at(-1)!;
    expect(latest.fromValue).toEqual([ALL_PERMISSIONS[0]!]);
    expect(latest.toValue).toEqual([ALL_PERMISSIONS[0]!, ALL_PERMISSIONS[1]!]);
    expect(latest.metadata).toMatchObject({ granted: [ALL_PERMISSIONS[1]!], revoked: [] });
  });

  it('refuses a code the platform does not define, and stores nothing', async () => {
    const id = await staffMember();
    const res = await put(id, ['conversations.delete']);
    expect(res.status).toBe(400);
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, id));
    expect(row!.permissions).toEqual([]);
  });

  it('refuses changing your own list, which would be granting yourself a permission', async () => {
    const [me] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
    const self = me?.id ?? (await ctx.db.select().from(schema.users).where(eq(schema.users.role, 'PLATFORM_ADMIN')))[0]!.id;
    const before = (await ctx.db.select().from(schema.users).where(eq(schema.users.id, self)))[0]!.permissions;
    const res = await put(self, [ALL_PERMISSIONS[0]!]);
    expect(res.status).toBe(400);
    const [after] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, self));
    // Unchanged: the refusal is not a half-write, whatever the account held before. The seeded console account holds
    // the two conversation codes, so comparing against its own prior value is the honest assertion rather than
    // against an empty array that only a never-granted account has.
    expect(after!.permissions).toEqual(before);
  });

  /**
   * The list alone cannot say whether anybody decided: an account stripped of every code and an account nobody has
   * ever granted one both hold `{}`. These three are that distinction, and the middle one is the case the write used
   * to lose - an early return for "nothing changed" left no trace of a deliberate revocation to nothing.
   */
  it('stamps a decision even when the list did not move, so an emptied account is not read as never set', async () => {
    const id = await staffMember();
    const [fresh] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, id));
    expect(fresh!.permissionsSetAt).toBeNull();

    const res = await put(id, []);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ id, permissions: [] });

    const [after] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, id));
    expect(after!.permissions).toEqual([]);
    expect(after!.permissionsSetAt).toBeInstanceOf(Date);

    // And the trail carries it, which the early return also skipped: a decision with no row is not a decision.
    const events = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.subjectId, id));
    const changed = events.filter((event) => event.action === 'user.permissions.changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.fromValue).toEqual([]);
    expect(changed[0]!.toValue).toEqual([]);
  });

  it('does not restamp on a repeat of the same call, so the stamp is when somebody decided', async () => {
    const id = await staffMember();
    await put(id, []);
    const [first] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, id));
    await put(id, []);
    const [second] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, id));
    expect(second!.permissionsSetAt!.getTime()).toBe(first!.permissionsSetAt!.getTime());
  });

  it('stamps a grant too, so a list that came from a decision is not confused with a role default', async () => {
    const id = await staffMember();
    await put(id, [ALL_PERMISSIONS[0]!]);
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, id));
    expect(row!.permissions).toEqual([ALL_PERMISSIONS[0]!]);
    expect(row!.permissionsSetAt).toBeInstanceOf(Date);
  });

  it('answers 404 for an account that does not exist', async () => {
    const res = await put('00000000-0000-4000-8000-000000000000', [ALL_PERMISSIONS[0]!]);
    expect(res.status).toBe(404);
  });

  /**
   * The scope is the half that makes the view codes safe, so a screen has to receive it rather than infer it from a
   * name: `campaigns.view` reads one branch and `campaigns.manage` moves the brand, and a client grouping by name
   * alone would put them in the same column.
   */
  it('lists the codes the platform defines with their scope, so a screen does not remember either', async () => {
    const res = await request(ctx.http()).get('/v1/admin/permissions').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual(ALL_PERMISSIONS.map((code) => ({ code, scope: PERMISSION_SCOPE[code] })));
    // Named explicitly, because the assertion above would pass with every scope wrong in the same way.
    expect(res.body.permissions).toContainEqual({ code: 'campaigns.view', scope: 'BRANCH' });
    expect(res.body.permissions).toContainEqual({ code: 'campaigns.manage', scope: 'BRAND' });
  });
});
