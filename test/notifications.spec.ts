import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { NotificationsService } from '../src/modules/notifications/notifications.service.js';
import { createTestApp, seededContext, tokenFor, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let svc: NotificationsService;
let ownerId: string;
let influencerUserId: string;
let ownerToken: string;
let influencerToken: string;

const row = (userId: string, over: Partial<Parameters<NotificationsService['write']>[1][number]> = {}) => ({
  userId,
  category: 'coverages' as const,
  title: 'تم استلام تغطية',
  body: 'استلمت {brand} تغطية جديدة من {influencer}.',
  bodyParams: { brand: 'نايل كوفي', influencer: 'سلمى' },
  subjectType: 'coverage',
  subjectId: null,
  subjectNames: { campaign: 'شتاء نايل', brand: 'نايل كوفي', influencer: 'سلمى' },
  actorKind: 'influencer' as const,
  actorId: null,
  actorName: 'سلمى',
  actorInitials: 'سع',
  status: 'requires_action' as const,
  statusLabel: 'بانتظار المراجعة',
  actionLabel: 'مراجعة التغطية',
  actionKind: 'primary' as const,
  actionTarget: '/coverages/1',
  icon: 'image',
  ...over,
});

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  ownerToken = s.ownerToken;
  influencerToken = s.influencerToken;
  svc = ctx.app.get(NotificationsService);
  const users = await ctx.db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users);
  ownerId = users.find((u) => u.email === 'owner1@zmarketeer.com')!.id;
  influencerUserId = users.find((u) => u.email === 'influencer1@example.com')!.id;
});

afterAll(async () => {
  await ctx.close();
});

describe('the journal page', () => {
  /**
   * The kept window is a setting, so it has to be read when the page is built. A row written just
   * outside a one-day window is invisible, and the same row is visible again once the window widens:
   * a cached read would answer the same both times.
   */
  it('keeps the window the setting names, read at the moment the page is built', async () => {
    const setRetention = (retentionDays: number, newest = 100) =>
      ctx.db
        .insert(schema.platformSettings)
        .values({ key: 'notifications', value: { retentionDays, newest } })
        .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: { retentionDays, newest } } });

    const old = new Date(Date.now() - 3 * 86_400_000);
    await svc.write(ctx.db, [row(ownerId, { category: 'system', title: 'قديمة', createdAt: old })]);

    await setRetention(1);
    const narrow = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    expect(narrow.body.rows.map((r: { title: string }) => r.title)).not.toContain('قديمة');

    await setRetention(30);
    const wide = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    expect(wide.body.rows.map((r: { title: string }) => r.title)).toContain('قديمة');

    await ctx.db.delete(schema.platformSettings).where(eq(schema.platformSettings.key, 'notifications'));
    // The row this case wrote is the only one outside the window; leaving it would change the counts
    // the cases after it assert.
    await ctx.db
      .delete(schema.notifications)
      .where(and(eq(schema.notifications.userId, ownerId), eq(schema.notifications.title, 'قديمة')));
  });

  it('writes one row per recipient and counts unread across the kept window', async () => {
    // Distinct timestamps on purpose: two rows written in the same millisecond have no order to assert,
    // and the page now breaks ties on the id so a page boundary is stable rather than physical.
    const t = Date.now();
    await svc.write(ctx.db, [
      row(ownerId, { createdAt: new Date(t - 2000) }),
      row(ownerId, { category: 'invitations', title: 'دعوة جديدة', status: 'none', createdAt: new Date(t) }),
    ]);
    await svc.write(ctx.db, [row(influencerUserId, { category: 'payments', title: 'دفعة قيد المراجعة' })]);

    const res = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.unread).toBe(2);
    // Newest first, and the two categories are counted separately rather than folded into one chip.
    expect(res.body.rows[0].title).toBe('دعوة جديدة');
    // One population for the whole response: the chips, the unread figure and the total all describe the
    // same two rows.
    expect(res.body.counts).toEqual({ total: 2, unread: 2, byCategory: { coverages: 1, invitations: 1 } });

    // Another recipient's row never appears in this person's page.
    const other = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${influencerToken}` });
    expect(other.body.rows).toHaveLength(1);
    expect(other.body.rows[0].category).toBe('payments');
  });

  it('filters by category, keeps the unread total scoped, and searches the body and the subject names', async () => {
    const byCategory = await request(ctx.http())
      .get('/v1/notifications?category=coverages')
      .set({ Authorization: `Bearer ${ownerToken}` });
    expect(byCategory.body.rows).toHaveLength(1);

    // The word is only in the subject names, not in the body: a search that misses it makes the row
    // unfindable by the one thing a person remembers.
    const bySubject = await request(ctx.http())
      .get('/v1/notifications?search=' + encodeURIComponent('شتاء نايل'))
      .set({ Authorization: `Bearer ${ownerToken}` });
    expect(bySubject.body.rows.length).toBeGreaterThan(0);
    expect(bySubject.body.rows.every((r: { subject: { names: { campaign?: string } } }) => r.subject.names.campaign === 'شتاء نايل')).toBe(true);
  });

  it('toggles one row read and marks a whole category read without touching the others', async () => {
    const list = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    const coverage = list.body.rows.find((r: { category: string }) => r.category === 'coverages');

    const read = await request(ctx.http())
      .post(`/v1/notifications/${coverage.id}/read`)
      .set({ Authorization: `Bearer ${ownerToken}` })
      .send({ read: true });
    expect(read.status).toBe(201);
    expect(read.body.read).toBe(true);
    expect(read.body.readAt).not.toBeNull();

    const after = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    expect(after.body.unread).toBe(1);

    // Someone else's row is not theirs to mark.
    const foreign = await request(ctx.http())
      .post(`/v1/notifications/${coverage.id}/read`)
      .set({ Authorization: `Bearer ${influencerToken}` })
      .send({ read: true });
    expect(foreign.status).toBe(404);

    const all = await request(ctx.http())
      .post('/v1/notifications/read-all')
      .set({ Authorization: `Bearer ${ownerToken}` })
      .send({ category: 'invitations' });
    expect(all.status).toBe(201);
    expect(all.body.changed).toBe(1);
    const final = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    expect(final.body.unread).toBe(0);
  });

  it('keeps ninety days: an old row is neither listed nor counted, even as the only row in its category', async () => {
    // A recipient with exactly two rows, so nothing but the floor can hide the old one.
    const [admin] = await ctx.db
      .select({ id: schema.users.id, role: schema.users.role })
      .from(schema.users)
      .where(eq(schema.users.email, 'admin@zmarketeer.com'));
    const adminToken = await tokenFor(ctx, admin.id, admin.role);
    await svc.write(ctx.db, [row(admin.id, { title: 'داخل النافذة', category: 'system' })]);
    await ctx.db.insert(schema.notifications).values({
      ...row(admin.id, { title: 'خارج النافذة', category: 'disputes' }),
      createdAt: new Date(Date.now() - 91 * 86_400_000),
    });

    const res = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${adminToken}` });
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].title).toBe('داخل النافذة');
    expect(res.body.counts.byCategory.disputes).toBeUndefined();
    expect(res.body.unread).toBe(1);
  });

  it('keeps the newest hundred rows and counts the kept window, not the page', async () => {
    await ctx.db.insert(schema.notifications).values(
      Array.from({ length: 101 }, (_, i) => ({
        ...row(ownerId, { title: `قديم ${i}`, category: 'system' as const }),
        createdAt: new Date(Date.now() - 5 * 86_400_000 - i * 1000),
      })),
    );

    const res = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    expect(res.body.rows).toHaveLength(100);
    // The count is of matching rows, not of the page: the window decides which rows are served, never how
    // many matched, so a chip reading 101 over a list of 100 is the truth rather than a lost row.
    expect(res.body.counts.byCategory.system).toBe(101);
    expect(res.body.counts.total).toBeGreaterThanOrEqual(101);
  });

  it('serves one population: the counts ignore the page and follow the filters', async () => {
    const all = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    const first = await request(ctx.http())
      .get('/v1/notifications?pageSize=1&page=1')
      .set({ Authorization: `Bearer ${ownerToken}` });
    const second = await request(ctx.http())
      .get('/v1/notifications?pageSize=1&page=2')
      .set({ Authorization: `Bearer ${ownerToken}` });

    // The page changes which rows are served and nothing else: a chip that shrank on page two would be a
    // chip nobody could trust.
    expect(first.body.rows).toHaveLength(1);
    expect(first.body.counts).toEqual(all.body.counts);
    expect(second.body.counts).toEqual(all.body.counts);
    expect(first.body.unread).toBe(all.body.counts.unread);

    // A category filter narrows the rows and nothing else: the chip row is a filter menu, so the other chips
    // keep their numbers and the selected chip's number is exactly the number of rows selecting it returns.
    const scoped = await request(ctx.http())
      .get('/v1/notifications?category=coverages')
      .set({ Authorization: `Bearer ${ownerToken}` });
    expect(scoped.body.counts).toEqual(all.body.counts);
    expect(scoped.body.rows.length).toBe(all.body.counts.byCategory.coverages);
    expect(scoped.body.total).toBe(scoped.body.rows.length);
  });

  it('renders the title as well as the body, so no payload carries a brace', async () => {
    await svc.write(ctx.db, [
      row(ownerId, {
        category: 'payments',
        title: 'اعتُمدت دفعة حملة {campaign}',
        body: 'البراند {brand}.',
        bodyParams: { campaign: 'حملة الصيف', brand: 'متجر النور' },
        subjectNames: { campaign: 'حملة الصيف', brand: 'متجر النور' },
      }),
    ]);

    const res = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${ownerToken}` });
    const served = res.body.rows.find((r: { title: string }) => r.title.includes('اعتُمدت دفعة حملة'));
    expect(served.title).toBe('اعتُمدت دفعة حملة حملة الصيف');
    expect(served.title).not.toContain('{');
    expect(served.body).toBe('البراند متجر النور.');
    expect(served.body).not.toContain('{');
    // The values still travel, so a surface that wants to re-render can.
    expect(served.bodyParams).toEqual({ campaign: 'حملة الصيف', brand: 'متجر النور' });

    await ctx.db
      .delete(schema.notifications)
      .where(and(eq(schema.notifications.userId, ownerId), eq(schema.notifications.category, 'payments')));
  });
});

describe('the test notification', () => {
  /**
   * The last leg of push is arrival on a phone, and nobody can make that happen from here. What this
   * route gives the person holding the phone is a way to prove it in seconds: press, and either the
   * notification arrives or it does not. It writes a journal row too, because a test that only reaches
   * the lock screen would leave half the requirement unproven.
   */
  it('writes a row the caller can read back, and says in its own words that it is a test', async () => {
    const sent = await request(ctx.http())
      .post('/v1/notifications/test')
      .set({ Authorization: `Bearer ${influencerToken}` });
    expect(sent.status).toBe(201);
    expect(sent.body).toEqual({ notifications: 1 });

    const listed = await request(ctx.http()).get('/v1/notifications').set({ Authorization: `Bearer ${influencerToken}` });
    const found = listed.body.rows.find((r: { title: string }) => r.title === 'إشعار تجريبي');
    expect(found).toBeTruthy();
    expect(found.category).toBe('system');
    expect(found.body).toContain('الإشعارات شغالة');

    await ctx.db
      .delete(schema.notifications)
      .where(and(eq(schema.notifications.userId, influencerUserId), eq(schema.notifications.category, 'system')));
  });
});
