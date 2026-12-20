import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * An organization row carries the country and the industry it can already be filtered by.
 *
 * The console's clients table has الدولة والنشاط as its second column, and it is how a person tells a Cairo
 * restaurant group from a Saudi holding. The list accepted `countryCode` and `industry` as filters and returned
 * neither value, so the column could not be drawn - a row that cannot show what it can be filtered by. The
 * aggregation is the CSV export's, deliberately: the screen and the downloaded file have to agree.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('the organization row the clients table draws', () => {
  it('carries the countries its branches are in and the industries its brands work in', async () => {
    const [organization] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
    // Two brands in two industries, and branches in two countries - the case the column exists for.
    const [firstBrand] = await ctx.db
      .insert(schema.brands)
      .values({ organizationId: organization.id, name: 'علامة أغذية', industry: 'FOOD_BEVERAGE' })
      .returning({ id: schema.brands.id });
    const [secondBrand] = await ctx.db
      .insert(schema.brands)
      .values({ organizationId: organization.id, name: 'علامة أثاث', industry: 'FURNITURE_HOME' })
      .returning({ id: schema.brands.id });
    await ctx.db.insert(schema.branches).values([
      { brandId: firstBrand.id, name: 'فرع القاهرة', countryCode: 'EG', currency: 'EGP' },
      { brandId: secondBrand.id, name: 'فرع الرياض', countryCode: 'SA', currency: 'SAR' },
    ]);

    const res = await request(ctx.http()).get('/v1/admin/organizations?pageSize=100').set(admin());
    expect(res.status).toBe(200);
    const row = res.body.items.find((item: { id: string }) => item.id === organization.id);
    expect(row).toBeDefined();
    // Both codes, in the row, so the column has something to draw without a second call.
    expect(row.country).toContain('EG');
    expect(row.country).toContain('SA');
    expect(row.industry).toContain('FOOD_BEVERAGE');
    expect(row.industry).toContain('FURNITURE_HOME');
    expect(typeof row.country).toBe('string');
    expect(typeof row.industry).toBe('string');
  });

  it('agrees with the filter: a row that names a country is found by filtering for it', async () => {
    const res = await request(ctx.http()).get('/v1/admin/organizations?countryCode=SA&pageSize=100').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    for (const row of res.body.items as { country: string }[]) expect(row.country).toContain('SA');

    const byIndustry = await request(ctx.http()).get('/v1/admin/organizations?industry=FURNITURE_HOME&pageSize=100').set(admin());
    expect(byIndustry.status).toBe(200);
    expect(byIndustry.body.items.length).toBeGreaterThan(0);
    for (const row of byIndustry.body.items as { industry: string }[]) expect(row.industry).toContain('FURNITURE_HOME');
  });

  it('writes the same values as the CSV export, so the screen and the file cannot disagree', async () => {
    const list = await request(ctx.http()).get('/v1/admin/organizations?pageSize=100').set(admin());
    const csv = await request(ctx.http()).get('/v1/admin/organizations/export').set(admin());
    expect(csv.status).toBe(200);
    const row = list.body.items[0] as { id: string; country: string; industry: string };
    // The export's columns are id, name, sector, country, city, ... - read the line for this id and compare.
    const line = csv.text.split('\r\n').find((entry: string) => entry.startsWith(row.id));
    expect(line).toBeDefined();
    const cells = line!.split(',');
    expect(cells[2]).toBe(row.industry);
    expect(cells[3]).toBe(row.country);
  });
});
