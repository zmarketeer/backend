import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The console's clients list takes three filters and no status filter. Country and industry do not live
 * on the organization: country is on a branch, industry on a brand, so each one is an EXISTS over what
 * hangs off the organization. These cases are about the two things that go wrong with that shape: an
 * organization with several matching rows coming back more than once, and the total disagreeing with
 * the page it was cut from.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const names = async (query: string) => {
  const res = await request(ctx.http()).get(`/v1/admin/organizations?pageSize=100${query}`).set(admin());
  expect(res.status).toBe(200);
  return { total: res.body.total as number, names: (res.body.items as { name: string }[]).map((row) => row.name) };
};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the organization list narrows by what the console asks for', () => {
  it('searches the organization name', async () => {
    const found = await names('&q=Nile');
    expect(found.names).toEqual(['Nile Retail Group']);
    expect(found.total).toBe(1);
    // A search box is typed into by a person, so case cannot matter.
    expect((await names('&q=nile')).names).toEqual(['Nile Retail Group']);
  });

  it('searches the brand name too, because the list shows the brand and not only the group', async () => {
    // "Glow Lab" is a brand; "Levant Beauty" is the organization it belongs to and does not contain the
    // word. A search that only read the organization would find nothing here.
    const found = await names('&q=Glow');
    expect(found.names).toEqual(['Levant Beauty']);
    expect(found.total).toBe(1);
  });

  it('answers an empty search as no filter rather than as an error', async () => {
    const all = await names('');
    expect(all.total).toBe(3);
    // A cleared input still sends the parameter.
    expect((await names('&q=')).total).toBe(3);
    expect((await names('&q=%20%20')).total).toBe(3);
  });

  it('filters by country through the organization branches, counting each organization once', async () => {
    // Levant Beauty has one branch in each country, so a join would return it twice. An EXISTS does not.
    const eg = await names('&countryCode=EG');
    expect(eg.names.sort()).toEqual(['Levant Beauty', 'Nile Retail Group']);
    expect(eg.total).toBe(2);

    const sa = await names('&countryCode=SA');
    expect(sa.names.sort()).toEqual(['Levant Beauty', 'Riyadh Coffee Co']);
    expect(sa.total).toBe(2);
  });

  it('filters by industry through the brand', async () => {
    const furniture = await names('&industry=FURNITURE_HOME');
    expect(furniture.names).toEqual(['Nile Retail Group']);
    expect(furniture.total).toBe(1);

    const beauty = await names('&industry=BEAUTY_CARE');
    expect(beauty.names).toEqual(['Levant Beauty']);
  });

  it('combines the filters, and the total counts the same set the page is cut from', async () => {
    const both = await names('&countryCode=SA&industry=FOOD_BEVERAGE');
    expect(both.names).toEqual(['Riyadh Coffee Co']);

    const page = await request(ctx.http()).get('/v1/admin/organizations?countryCode=EG&pageSize=1').set(admin());
    expect(page.body.total).toBe(2);
    expect(page.body.items).toHaveLength(1);
  });

  it('answers a filter nothing matches with an empty page, not an error', async () => {
    const none = await names('&q=no-such-client-anywhere');
    expect(none).toEqual({ total: 0, names: [] });
    // An unknown country or industry is an empty list: the dropdown only offers values that exist, and a
    // hand-typed one should not look like a server fault.
    expect((await names('&countryCode=ZZ')).total).toBe(0);
    expect((await names('&industry=NOT_A_SECTOR')).total).toBe(0);
  });

  it('offers the industry vocabulary the filter needs, with the labels a person reads', async () => {
    const res = await request(ctx.http()).get('/v1/admin/industries').set(admin());
    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.arrayContaining([
        { code: 'FURNITURE_HOME', labelAr: 'أثاث ومنزل' },
        { code: 'FOOD_BEVERAGE', labelAr: 'أغذية ومشروبات' },
        { code: 'BEAUTY_CARE', labelAr: 'تجميل وعناية' },
      ]),
    );
    // The brand portal's sector list and the console's filter are the same list, not two copies.
    expect((await request(ctx.http()).get('/v1/admin/industries').set(headers(seed.ownerToken, seed.brandId))).status).toBe(403);
  });
});
