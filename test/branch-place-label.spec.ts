import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The place a branch sits at: its coordinates and the words a person calls it by.
 *
 * Coordinates already existed and were writable; the label is what the map's card and a check-in screen
 * name. The cases here pin the three things that are easy to get wrong: the label survives a round trip
 * through create and update, it is independent of the pin (a branch can be named before it is mapped),
 * and clearing it leaves null rather than an empty string a card would print as a value.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const asOwner = () => headers(seed.ownerToken, seed.brandId);

async function branch(id: string) {
  const [row] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, id));
  return row;
}

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('a branch’s place', () => {
  it('stores the coordinates and the label on create, and returns both', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/branches')
      .set(asOwner())
      .send({ name: 'فرع المعادي', countryCode: 'EG', city: 'القاهرة', latitude: 29.9602, longitude: 31.2569, placeLabel: ' كورنيش المعادي ' });
    expect(res.status).toBe(201);
    // Trimmed on the way in: the label is printed on a card, and a stray space is a typo nobody can see.
    expect(res.body.placeLabel).toBe('كورنيش المعادي');

    const row = await branch(res.body.id);
    expect(Number(row.latitude)).toBeCloseTo(29.9602, 4);
    expect(Number(row.longitude)).toBeCloseTo(31.2569, 4);
    expect(row.placeLabel).toBe('كورنيش المعادي');

    const list = await request(ctx.http()).get('/v1/brand/branches').set(asOwner());
    const found = list.body.find((b: any) => b.id === res.body.id);
    expect(found.placeLabel).toBe('كورنيش المعادي');
  });

  it('takes a label with no coordinates, because a place can be named before it is mapped', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/branches')
      .set(asOwner())
      .send({ name: 'فرع مدينة نصر', countryCode: 'EG', placeLabel: 'مدينة نصر' });
    expect(res.status).toBe(201);
    expect(res.body.placeLabel).toBe('مدينة نصر');
    const row = await branch(res.body.id);
    expect(row.latitude).toBeNull();
    expect(row.longitude).toBeNull();
  });

  it('moves the pin and renames the place on update, and clears the label with null', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/branches')
      .set(asOwner())
      .send({ name: 'فرع الزمالك', countryCode: 'EG', latitude: 30.06, longitude: 31.22, placeLabel: 'الزمالك' });
    expect(created.status).toBe(201);

    const moved = await request(ctx.http())
      .patch(`/v1/brand/branches/${created.body.id}`)
      .set(asOwner())
      .send({ latitude: 30.0621, longitude: 31.2213, placeLabel: 'شارع 26 يوليو' });
    expect(moved.status).toBe(200);
    expect(moved.body.placeLabel).toBe('شارع 26 يوليو');
    const row = await branch(created.body.id);
    expect(Number(row.latitude)).toBeCloseTo(30.0621, 4);

    const cleared = await request(ctx.http())
      .patch(`/v1/brand/branches/${created.body.id}`)
      .set(asOwner())
      .send({ placeLabel: null });
    expect(cleared.body.placeLabel).toBeNull();
    // The pin survives clearing the name: they are two facts, and dropping one must not drop the other.
    expect(Number((await branch(created.body.id)).latitude)).toBeCloseTo(30.0621, 4);
  });

  it('refuses a coordinate outside the world, and keeps the stored pin', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/branches')
      .set(asOwner())
      .send({ name: 'فرع سموحة', countryCode: 'EG', latitude: 31.2, longitude: 29.95 });
    expect(created.status).toBe(201);

    const bad = await request(ctx.http())
      .patch(`/v1/brand/branches/${created.body.id}`)
      .set(asOwner())
      .send({ latitude: 91 });
    expect(bad.status).toBe(400);
    expect(Number((await branch(created.body.id)).latitude)).toBeCloseTo(31.2, 4);
  });
});
