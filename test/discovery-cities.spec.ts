import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const brand = () => headers(seed.ownerToken, seed.brandId);

type CityRow = { countryCode: string; city: string };

describe('the cities the discovery filter can offer', () => {
  it('lists each city once, with its country, sorted', async () => {
    const res = await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand());
    expect(res.status).toBe(200);
    const items = res.body.items as CityRow[];
    expect(items.length).toBeGreaterThan(0);
    for (const row of items) {
      expect(row.countryCode).toMatch(/^[A-Z]{2}$/);
      expect(row.city.trim().length).toBeGreaterThan(0);
    }
    // No duplicate city within a country: the rail draws options, and two identical options are a bug.
    const seen = new Set(items.map((row) => `${row.countryCode}|${row.city}`));
    expect(seen.size).toBe(items.length);
    // Countries come out in one block each. The order inside a country is the database's collation,
    // which is not something a caller should depend on, so it is not asserted here.
    const countries = items.map((row) => row.countryCode);
    expect(countries).toEqual([...countries].sort());
  });

  it('narrows to one country when the rail asks', async () => {
    const all = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    const eg = all.filter((row) => row.countryCode === 'EG');
    const sa = all.filter((row) => row.countryCode === 'SA');
    // Both countries are seeded, so the case cannot pass on an empty comparison.
    expect(eg.length).toBeGreaterThan(0);
    expect(sa.length).toBeGreaterThan(0);

    const narrowed = await request(ctx.http()).get('/v1/brand/influencers/cities').query({ country: 'SA' }).set(brand());
    expect(narrowed.status).toBe(200);
    const items = narrowed.body.items as CityRow[];
    expect(items.length).toBe(sa.length);
    expect(items.every((row) => row.countryCode === 'SA')).toBe(true);
  });

  it('refuses a country that is not a two-letter code', async () => {
    const res = await request(ctx.http()).get('/v1/brand/influencers/cities').query({ country: 'Egypt' }).set(brand());
    expect(res.status).toBe(400);
  });

  it('offers a city only while a brand can see a profile in it', async () => {
    // A city with nobody reachable in it is not an option: the rail would filter to an empty list.
    const city = 'مدينة اختبار الفلاتر';
    const [target] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .limit(1);
    await ctx.db
      .update(schema.influencers)
      .set({ city, approvalStatus: 'PENDING', isVisible: true })
      .where(eq(schema.influencers.id, target.id));

    const hidden = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    expect(hidden.some((row) => row.city === city)).toBe(false);

    await ctx.db.update(schema.influencers).set({ approvalStatus: 'APPROVED' }).where(eq(schema.influencers.id, target.id));
    const shown = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    expect(shown.some((row) => row.city === city)).toBe(true);

    await ctx.db.update(schema.influencers).set({ isVisible: false }).where(eq(schema.influencers.id, target.id));
    const hiddenAgain = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    expect(hiddenAgain.some((row) => row.city === city)).toBe(false);
  });
});
