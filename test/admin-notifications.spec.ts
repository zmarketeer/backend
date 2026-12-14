import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { schema } from '../src/db/db.js';
import { NotificationsService } from '../src/modules/notifications/notifications.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let svc: NotificationsService;
let adminToken: string;
let ownerToken: string;
let adminUserId: string;

const row = (
  createdAt: Date,
  over: Partial<Parameters<NotificationsService['write']>[1][number]> = {},
) => ({
  userId: adminUserId,
  category: 'campaigns' as const,
  title: 'حملة جديدة بانتظار المراجعة',
  body: 'أنشأ {brand} حملة جديدة.',
  bodyParams: { brand: 'نايل هوم' },
  subjectType: 'campaign',
  subjectId: null,
  subjectNames: { campaign: 'تجديد المنزل الشتوي', brand: 'نايل هوم' },
  actorKind: 'brand' as const,
  actorId: null,
  actorName: 'نايل هوم',
  actorInitials: 'نه',
  status: 'requires_action' as const,
  statusLabel: 'بانتظار الموافقة',
  actionLabel: 'مراجعة الحملة',
  actionKind: 'primary' as const,
  actionTarget: '/campaigns/1',
  icon: 'megaphone',
  createdAt,
  ...over,
});

// The seed writes no notification rows at all (a count straight after seeding returns zero, asserted in
// test/platform-emitters.spec.ts), so every row this file reads is one it wrote. The queries below are
// still bracketed to the window this test filled, so the counts describe these five rows and nothing else.
const DAY = 86_400_000;
const FROM = new Date(Date.now() - 11 * DAY);
const TO = new Date(Date.now() - 3 * DAY);
const window = { from: FROM.toISOString(), to: TO.toISOString() };

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  adminToken = s.adminToken;
  ownerToken = s.ownerToken;
  svc = ctx.app.get(NotificationsService);
  const users = await ctx.db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users);
  adminUserId = users.find((u) => u.email === 'admin@zmarketeer.com')!.id;

  // Five rows for the platform admin, newest last, spread over two days so a period filter has
  // something to cut, and over four categories so the counts are not one bucket.
  const base = Date.now() - 10 * DAY;
  await svc.write(ctx.db, [
    row(new Date(base), { category: 'campaigns', title: 'حملة جديدة بانتظار المراجعة' }),
    row(new Date(base + 1000), { category: 'campaigns', title: 'حملة ثانية بانتظار المراجعة' }),
    row(new Date(base + 2000), { category: 'coverages', title: 'تغطية بانتظار المراجعة' }),
    row(new Date(base + 5 * DAY), { category: 'verification_licences', title: 'طلب توثيق جديد' }),
    row(new Date(base + 6 * DAY), { category: 'payments', title: 'تحويل بانتظار المراجعة' }),
  ]);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the notification centre feed', () => {
  it('pages inside the window and reports the window, not the page', async () => {
    const first = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ page: 1, pageSize: 2, ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(first.status).toBe(200);
    expect(first.body.rows).toHaveLength(2);
    expect(first.body.page).toBe(1);
    expect(first.body.pageSize).toBe(2);
    // The total counts every row the filter matches, so the screen can say how many pages there are.
    expect(first.body.total).toBe(5);

    const last = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ page: 3, pageSize: 2, ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(last.body.rows).toHaveLength(1);
    // Newest first, and no row appears on two pages.
    expect(last.body.rows[0].title).toBe('حملة جديدة بانتظار المراجعة');
    const ids = new Set([...first.body.rows, ...last.body.rows].map((r: { id: string }) => r.id));
    expect(ids.size).toBe(3);
  });

  it('carries the per-category counts over the whole window for the five chips', async () => {
    const res = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ page: 1, pageSize: 2, ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(res.status).toBe(200);
    // One population: the chips, the unread figure and the total describe the same five rows, and the page
    // size above does not change any of them.
    expect(res.body.counts).toEqual({
      total: 5,
      unread: 5,
      byCategory: { campaigns: 2, coverages: 1, verification_licences: 1, payments: 1 },
    });
    expect(res.body.unread).toBe(5);
  });

  it('filters by a search term, an unread state and a period', async () => {
    const search = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ search: 'توثيق', ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(search.status).toBe(200);
    expect(search.body.total).toBe(1);
    expect(search.body.rows[0].title).toBe('طلب توثيق جديد');

    const coverages = await svc.list(adminUserId, { search: 'تغطية', from: FROM, to: TO });
    await svc.setRead(adminUserId, coverages.rows[0].id, true);
    const unread = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ unread: true, ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(unread.body.total).toBe(4);

    // A period that starts after the first two rows: only the later ones answer.
    const from = new Date(Date.now() - 6 * DAY).toISOString();
    const period = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ from, to: TO.toISOString() })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(period.status).toBe(200);
    expect(period.body.total).toBe(2);
  });

  it('reads more than one category as a single filter, so a chip gets its rows and its total at once', async () => {
    const repeated = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ category: ['campaigns', 'coverages'], pageSize: 2, ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(repeated.status).toBe(200);
    // Two campaigns and one coverage: the total counts the filter, not the page.
    expect(repeated.body.total).toBe(3);
    expect(repeated.body.rows).toHaveLength(2);
    expect(repeated.body.rows.every((row: { category: string }) => ['campaigns', 'coverages'].includes(row.category))).toBe(true);
    // A chip next to the selected one keeps its number, and the selected chips add up to the rows the filter
    // returns: the counts describe the feed, the rows obey the filter.
    expect(repeated.body.counts).toEqual({
      total: 5,
      unread: 4,
      byCategory: { campaigns: 2, coverages: 1, verification_licences: 1, payments: 1 },
    });
    expect(repeated.body.counts.byCategory.campaigns + repeated.body.counts.byCategory.coverages).toBe(repeated.body.total);

    // A comma list is the same filter.
    const listed = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ categories: 'campaigns,coverages', ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(listed.status).toBe(200);
    expect(listed.body.total).toBe(3);

    // One category still means one category.
    const single = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ category: 'payments', ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(single.body.total).toBe(1);

    // An unknown name is refused rather than silently dropped.
    const unknown = await request(ctx.http())
      .get('/v1/admin/notifications')
      .query({ category: 'campaigns,everything', ...window })
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(unknown.status).toBe(400);
  });

  it('is behind the admin session, not open to a brand', async () => {
    const res = await request(ctx.http())
      .get('/v1/admin/notifications')
      .set({ Authorization: `Bearer ${ownerToken}` });
    expect(res.status).toBe(403);
  });
});
