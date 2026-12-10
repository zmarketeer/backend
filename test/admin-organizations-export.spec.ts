import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { ORGANIZATION_EXPORT_COLUMNS } from '../src/modules/platform/admin.service.js';

/**
 * The clients download. Two things are worth pinning: the file holds the set the filters name and not
 * the page the list happened to show, and its header comes from the one column list rather than from a
 * second copy of the field names that could drift from it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
// Unique to this case so the seeded clients cannot be part of an assertion by accident.
const TOKEN = 'ZMX-EXPORT-7f3a';
const body = (res: request.Response) => String(res.text ?? '').replace(/^\uFEFF/, '');

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the clients export', () => {
  it('holds every client the filter names, not the page the list would show', async () => {
    const [owner] = await ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const [first] = await ctx.db
      .insert(schema.organizations)
      .values({ name: `${TOKEN} النور`, ownerUserId: owner.id })
      .returning();
    const [second] = await ctx.db
      .insert(schema.organizations)
      .values({ name: `${TOKEN}, "two"`, ownerUserId: owner.id })
      .returning();

    // The list, for the count the file has to agree with.
    const list = await request(ctx.http()).get('/v1/admin/organizations').query({ q: TOKEN }).set(admin());
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);

    // pageSize is the list's page size. A download that honoured it would hand back one row out of two,
    // which is how a file quietly ends up shorter than the screen it was taken from.
    const file = await request(ctx.http())
      .get('/v1/admin/organizations/export')
      .query({ q: TOKEN, pageSize: 1 })
      .set(admin());
    expect(file.status).toBe(200);
    expect(String(file.headers['content-type'])).toContain('text/csv');
    expect(String(file.headers['content-disposition'])).toContain('attachment;');
    expect(String(file.headers['content-disposition'])).toContain('.csv');

    const lines = body(file).trimEnd().split('\r\n');
    expect(lines[0]).toBe(ORGANIZATION_EXPORT_COLUMNS.map((column) => column.header).join(','));
    expect(lines).toHaveLength(3);
    for (const row of [first, second]) expect(body(file)).toContain(row.id);
    // A comma and a quote inside a name are one field, not two columns: quoted, and the quote doubled.
    expect(body(file)).toContain(`"${TOKEN}, ""two"""`);
  });

  it('names its columns in Arabic, the language the person opening it reads', async () => {
    // A header row is read, not parsed: no app in this repo reads these names, and the console has no
    // export button, so the words belong to the person opening the file in Excel.
    const file = await request(ctx.http()).get('/v1/admin/organizations/export').set(admin()).expect(200);
    expect(body(file).split('\r\n')[0]).toBe(
      'المعرّف,اسم المؤسسة,القطاع,الدولة,المدينة,عدد العلامات,الفروع,أعضاء الفريق,تاريخ التسجيل',
    );
  });

  it('answers a filter that matches nothing with a header and no rows, not a 404', async () => {
    const empty = await request(ctx.http())
      .get('/v1/admin/organizations/export')
      .query({ q: `${TOKEN}-nobody` })
      .set(admin());
    expect(empty.status).toBe(200);
    expect(body(empty).trimEnd().split('\r\n')).toHaveLength(1);
  });

  it('is a platform read: the brand owner is refused', async () => {
    const refused = await request(ctx.http())
      .get('/v1/admin/organizations/export')
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});
