import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The organisation page's top block: its own contact and identity, its people, and its branches.
 *
 * The frame draws a phone, a tax number, a country and a city for the organisation itself, a tile counting its
 * users by role, and a branch block with an address and two sets of hours. The read carried none of them, and
 * the country it could show was a branch's - so an organisation with no branches had no country at all.
 *
 * What these tests hold the API to: the four fields are the organisation's own and null until somebody fills
 * them in, the tile counts a person once with the highest role they hold, and a branch row draws its block in
 * one call instead of one per branch.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let organizationId: string;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const detail = () => request(ctx.http()).get(`/v1/admin/organizations/${organizationId}`).set(admin());

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
  const [organization] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
  organizationId = organization.id;
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('the organisation’s own contact and identity', () => {
  it('answers null for all four until somebody fills them in, then reads back what was written', async () => {
    const before = await detail();
    expect(before.status).toBe(200);
    // Null, not an empty string and not a country borrowed from a branch: nobody has asked this organisation.
    expect(before.body.phone).toBeNull();
    expect(before.body.taxNumber).toBeNull();
    expect(before.body.countryCode).toBeNull();
    expect(before.body.city).toBeNull();

    const write = await request(ctx.http())
      .patch(`/v1/admin/organizations/${organizationId}`)
      .set(admin())
      .send({ phone: '+20 100 000 0000', taxNumber: '512-345-678', countryCode: 'eg', city: 'الجيزة' });
    expect(write.status).toBe(200);
    expect(write.body.phone).toBe('+20 100 000 0000');
    expect(write.body.taxNumber).toBe('512-345-678');
    // The code is stored as the list writes it, whatever case the caller sent.
    expect(write.body.countryCode).toBe('EG');
    expect(write.body.city).toBe('الجيزة');

    const after = await detail();
    expect(after.body.phone).toBe('+20 100 000 0000');
    expect(after.body.taxNumber).toBe('512-345-678');
    expect(after.body.countryCode).toBe('EG');
    expect(after.body.city).toBe('الجيزة');

    // Clearing is a null, and an empty string is the same absence rather than a stored blank.
    const cleared = await request(ctx.http())
      .patch(`/v1/admin/organizations/${organizationId}`)
      .set(admin())
      .send({ phone: null, taxNumber: '', countryCode: null, city: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.phone).toBeNull();
    expect(cleared.body.taxNumber).toBeNull();
    expect(cleared.body.countryCode).toBeNull();
    expect(cleared.body.city).toBeNull();
  });

  it('refuses a country the platform does not carry, and keeps the one that is there', async () => {
    await request(ctx.http())
      .patch(`/v1/admin/organizations/${organizationId}`)
      .set(admin())
      .send({ countryCode: 'SA' })
      .expect(200);

    const refused = await request(ctx.http())
      .patch(`/v1/admin/organizations/${organizationId}`)
      .set(admin())
      .send({ countryCode: 'ZZ' });
    expect(refused.status).toBe(400);

    const after = await detail();
    expect(after.body.countryCode).toBe('SA');
  });

  it('leaves a field alone when the patch does not mention it', async () => {
    await request(ctx.http())
      .patch(`/v1/admin/organizations/${organizationId}`)
      .set(admin())
      .send({ taxNumber: '777-888-999' })
      .expect(200);

    const after = await detail();
    // A console form that does not carry the phone cannot wipe it by saving the page.
    expect(after.body.taxNumber).toBe('777-888-999');
    expect(after.body.countryCode).toBe('SA');
  });
});

describe('the people under the organisation', () => {
  it('counts a person once, with the highest role they hold, and names the brands they are in', async () => {
    const [organization] = await ctx.db
      .select({ id: schema.organizations.id, ownerUserId: schema.organizations.ownerUserId })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, organizationId));
    const [existingBrand] = await ctx.db
      .select({ id: schema.brands.id, name: schema.brands.name })
      .from(schema.brands)
      .where(eq(schema.brands.organizationId, organizationId))
      .limit(1);
    // A second brand under the same organisation: the case where one person is in two of its brands.
    const [secondBrand] = await ctx.db
      .insert(schema.brands)
      .values({ organizationId, name: 'علامة تانية' })
      .returning({ id: schema.brands.id, name: schema.brands.name });
    const firstBrand = existingBrand;

    // One person, two brands in the same organisation, with a different role in each.
    const [manager] = await ctx.db
      .insert(schema.users)
      .values({ email: 'org-manager@example.com', passwordHash: 'x', fullName: 'مدير العلامة', role: 'BRAND_MANAGER' })
      .returning({ id: schema.users.id });
    await ctx.db.insert(schema.brandMembers).values([
      { userId: manager.id, brandId: firstBrand.id, role: 'BRAND_MANAGER' },
      { userId: manager.id, brandId: secondBrand.id, role: 'BRANCH_STAFF' },
    ]);
    const [staff] = await ctx.db
      .insert(schema.users)
      .values({ email: 'org-staff@example.com', passwordHash: 'x', fullName: 'موظف الفرع', role: 'BRANCH_STAFF' })
      .returning({ id: schema.users.id });
    await ctx.db.insert(schema.brandMembers).values({ userId: staff.id, brandId: firstBrand.id, role: 'BRANCH_STAFF' });

    const res = await detail();
    expect(res.status).toBe(200);
    const team = res.body.team as {
      total: number;
      managers: number;
      members: number;
      users: { id: string; role: string; brands: string[]; lastActiveAt: string | null; isActive: boolean }[];
    };

    const listed = team.users.filter((user) => user.id === manager.id);
    // Listed once, not twice, and as a manager because that is the higher of the two roles.
    expect(listed).toHaveLength(1);
    expect(listed[0].role).toBe('BRAND_MANAGER');
    expect(listed[0].brands.sort()).toEqual([firstBrand.name, secondBrand.name].sort());
    expect(team.users.find((user) => user.id === staff.id)?.role).toBe('BRANCH_STAFF');

    // The owner is one of the organisation's people even when no membership row names them: an organisation
    // whose brands were created before the owner joined a team still has an owner, and a tile that reads zero
    // beside their name is a wrong count rather than an empty one.
    await ctx.db.delete(schema.brandMembers).where(eq(schema.brandMembers.userId, organization.ownerUserId));
    const afterOwnerRemoval = await detail();
    expect((afterOwnerRemoval.body.team.users as { id: string }[]).some((user) => user.id === organization.ownerUserId)).toBe(true);

    // The tile and the list describe the same people: a count that disagrees with its own list is the defect.
    expect(team.total).toBe(team.users.length);
    expect(team.managers + team.members).toBe(team.total);
    expect(team.managers).toBeGreaterThanOrEqual(1);
    expect(team.members).toBeGreaterThanOrEqual(1);
  });

  /**
   * What each person actually holds, on the read the console already makes.
   *
   * Two rows, deliberately: one holding codes, one holding none. The second is the case 0143 leaves alone - a row
   * whose array was emptied on purpose has a recorded decision and is skipped - so an empty list is a finding and
   * has to come back empty rather than being filled from the role it sits next to.
   */
  it('carries what each person holds, and leaves an empty list empty', async () => {
    const [holder] = await ctx.db
      .insert(schema.users)
      .values({
        email: 'org-perms-holder@example.com',
        passwordHash: 'x',
        fullName: 'حاملة الصلاحيات',
        role: 'ORG_OWNER',
        permissions: ['campaigns.view', 'wallet.read'],
        permissionsSetAt: new Date(),
      })
      .returning({ id: schema.users.id });
    const [empty] = await ctx.db
      .insert(schema.users)
      .values({
        email: 'org-perms-empty@example.com',
        passwordHash: 'x',
        fullName: 'مالكة بلا صلاحيات',
        role: 'ORG_OWNER',
        permissions: [],
        // A decision was recorded, and it was "nothing". The role does not fill it back in.
        permissionsSetAt: new Date(),
      })
      .returning({ id: schema.users.id });
    const [brand] = await ctx.db.select({ id: schema.brands.id }).from(schema.brands).where(eq(schema.brands.organizationId, organizationId)).limit(1);
    await ctx.db.insert(schema.brandMembers).values([
      { userId: holder.id, brandId: brand.id, role: 'ORG_OWNER' },
      { userId: empty.id, brandId: brand.id, role: 'ORG_OWNER' },
    ]);

    const res = await detail();
    expect(res.status).toBe(200);
    const users = res.body.team.users as { id: string; permissions: string[] }[];
    expect(users.find((user) => user.id === holder.id)?.permissions.sort()).toEqual(['campaigns.view', 'wallet.read']);
    // Empty, not absent and not the nine codes an owner "should" have.
    expect(users.find((user) => user.id === empty.id)?.permissions).toEqual([]);
  });

  it('does not count our own account manager as one of the client’s users', async () => {
    const [accountManager] = await ctx.db
      .insert(schema.users)
      .values({ email: 'account-manager@example.com', passwordHash: 'x', fullName: 'مدير الحساب', role: 'PLATFORM_ADMIN' })
      .returning({ id: schema.users.id });
    // The column is not on the drizzle table definition, so it is written the way the service writes it.
    await ctx.db.execute(sql`update organizations set account_manager_user_id = ${accountManager.id}::uuid where id = ${organizationId}::uuid`);

    const res = await detail();
    expect(res.status).toBe(200);
    const users = res.body.team.users as { id: string }[];
    expect(users.some((user) => user.id === accountManager.id)).toBe(false);
  });

  it('answers null for last active until a session exists, then the instant of that session', async () => {
    const [person] = await ctx.db
      .insert(schema.users)
      .values({ email: 'never-signed-in@example.com', passwordHash: 'x', fullName: 'لم يدخل بعد', role: 'BRANCH_STAFF' })
      .returning({ id: schema.users.id });
    const [brand] = await ctx.db
      .select({ id: schema.brands.id })
      .from(schema.brands)
      .where(eq(schema.brands.organizationId, organizationId))
      .limit(1);
    await ctx.db.insert(schema.brandMembers).values({ userId: person.id, brandId: brand.id, role: 'BRANCH_STAFF' });

    const before = await detail();
    const beforeRow = (before.body.team.users as { id: string; lastActiveAt: string | null }[]).find((user) => user.id === person.id);
    expect(beforeRow).toBeDefined();
    // Null is "nothing has ever recorded this", which is not the same as an old date.
    expect(beforeRow!.lastActiveAt).toBeNull();

    const issuedAt = new Date('2026-12-20T09:15:00.000Z');
    await ctx.db.insert(schema.refreshTokens).values({
      userId: person.id,
      tokenHash: `spec-${person.id}`,
      expiresAt: new Date('2027-01-20T09:15:00.000Z'),
      createdAt: issuedAt,
    });

    const after = await detail();
    const afterRow = (after.body.team.users as { id: string; lastActiveAt: string | null }[]).find((user) => user.id === person.id);
    expect(afterRow!.lastActiveAt).toBe(issuedAt.toISOString());
  });
});

describe('the branch block', () => {
  it('carries the address and both sets of hours in the list the console reads for the organisation', async () => {
    const [brand] = await ctx.db
      .select({ id: schema.brands.id })
      .from(schema.brands)
      .where(eq(schema.brands.organizationId, organizationId))
      .limit(1);
    const [branch] = await ctx.db
      .insert(schema.branches)
      .values({
        brandId: brand.id,
        name: 'فرع الدقي',
        countryCode: 'EG',
        city: 'الجيزة',
        address: '١٢ شارع التحرير، الدقي',
        phone: '+20 100 111 2222',
        currency: 'EGP',
      })
      .returning({ id: schema.branches.id });
    await ctx.db.insert(schema.branchWorkingHours).values([
      { branchId: branch.id, kind: 'OPENING', dayOfWeek: 0, isClosed: false, opensAt: '10:00', closesAt: '23:00' },
      { branchId: branch.id, kind: 'OPENING', dayOfWeek: 1, isClosed: true, opensAt: null, closesAt: null },
      { branchId: branch.id, kind: 'VISIT', dayOfWeek: 2, isClosed: false, opensAt: '14:00', closesAt: '17:00' },
    ]);

    const res = await request(ctx.http())
      .get(`/v1/admin/branches?organizationId=${organizationId}&pageSize=100`)
      .set(admin());
    expect(res.status).toBe(200);
    const row = (res.body.items as {
      id: string;
      address: string | null;
      phone: string | null;
      openingHours: { dayOfWeek: number; isClosed: boolean; opensAt: string | null; closesAt: string | null }[];
      visitHours: { dayOfWeek: number; isClosed: boolean; opensAt: string | null; closesAt: string | null }[];
    }[]).find((item) => item.id === branch.id);

    expect(row).toBeDefined();
    expect(row!.address).toBe('١٢ شارع التحرير، الدقي');
    expect(row!.phone).toBe('+20 100 111 2222');
    // Opening hours are the public ones; the visit hours are a separate set on the same block.
    expect(row!.openingHours).toHaveLength(2);
    expect(row!.openingHours.find((day) => day.dayOfWeek === 0)).toMatchObject({ isClosed: false, opensAt: '10:00', closesAt: '23:00' });
    expect(row!.openingHours.find((day) => day.dayOfWeek === 1)).toMatchObject({ isClosed: true, opensAt: null, closesAt: null });
    expect(row!.visitHours).toHaveLength(1);
    expect(row!.visitHours[0]).toMatchObject({ dayOfWeek: 2, opensAt: '14:00', closesAt: '17:00' });
  });

  it('leaves both hour sets empty for a branch nobody has filled in, rather than inventing a closed week', async () => {
    const [brand] = await ctx.db
      .select({ id: schema.brands.id })
      .from(schema.brands)
      .where(eq(schema.brands.organizationId, organizationId))
      .limit(1);
    const [branch] = await ctx.db
      .insert(schema.branches)
      .values({ brandId: brand.id, name: 'فرع بلا مواعيد', countryCode: 'EG', currency: 'EGP' })
      .returning({ id: schema.branches.id });

    const res = await request(ctx.http())
      .get(`/v1/admin/branches?organizationId=${organizationId}&pageSize=100`)
      .set(admin());
    const row = (res.body.items as { id: string; openingHours: unknown[]; visitHours: unknown[]; address: string | null }[]).find(
      (item) => item.id === branch.id,
    );
    expect(row).toBeDefined();
    expect(row!.openingHours).toEqual([]);
    expect(row!.visitHours).toEqual([]);
    expect(row!.address).toBeNull();
  });
});
