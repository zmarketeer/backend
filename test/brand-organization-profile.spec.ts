import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The organisation behind the brand: its country, its commercial registry number and its logo.
 *
 * The portal's organisation tab already draws all three and prints "not available" for the two it has
 * no source for. These tests pin the source: the profile endpoint writes them, `/v1/me/brands` returns
 * them, and a value that is cleared reads as null rather than as an empty string that a screen would
 * draw as a value.
 *
 * The logo is a storage key and never a URL, so the last case here proves the key can only be one of
 * this brand's own objects: a key minted for another brand is refused rather than stored.
 */
const mediaRoot = await mkdtemp(join(tmpdir(), 'brand-org-profile-'));
const s3Env = {
  S3_ENDPOINT: process.env.S3_ENDPOINT,
  S3_BUCKET: process.env.S3_BUCKET,
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY,
  S3_SECRET_KEY: process.env.S3_SECRET_KEY,
  S3_PUBLIC_BASE_URL: process.env.S3_PUBLIC_BASE_URL,
};
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY;
delete process.env.S3_SECRET_KEY;
delete process.env.S3_PUBLIC_BASE_URL;
process.env.STORAGE_LOCAL_DIR = mediaRoot;

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const asOwner = () => headers(seed.ownerToken, seed.brandId);
const patch = (body: Record<string, unknown>) => request(ctx.http()).patch('/v1/brand/profile').set(asOwner()).send(body);
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5c40000000049454e44ae426082',
  'hex',
);

/** The organisation row the brand belongs to, read straight from the table. */
async function organization() {
  const [brand] = await ctx.db
    .select({ organizationId: schema.brands.organizationId })
    .from(schema.brands)
    .where(eq(schema.brands.id, seed.brandId));
  const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, brand.organizationId));
  return org;
}

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 180_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(s3Env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await ctx.close();
});

describe('the organisation fields on the brand profile', () => {
  it('stores the country and the registry number, and returns them on the brand list', async () => {
    const res = await patch({ countryCode: 'eg', registryNumber: ' 123456 ' });
    expect(res.status).toBe(200);
    // Lower case in, upper case stored: the column is a two-letter code and every reader compares it as one.
    expect(res.body).toMatchObject({ organizationCountryCode: 'EG', organizationRegistryNumber: '123456' });

    const org = await organization();
    expect(org.countryCode).toBe('EG');
    expect(org.registryNumber).toBe('123456');

    const mine = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${seed.ownerToken}` });
    const row = mine.body.find((b: any) => b.id === seed.brandId);
    expect(row.organizationCountryCode).toBe('EG');
    expect(row.organizationRegistryNumber).toBe('123456');
  });

  it('serves the organisation tax number the console sets, and null when nobody has set one', async () => {
    // Read-only on this route: the console's organisation page is where it is written, and the brand's own
    // screen only prints it. A field the billing block needs that the portal had no source for at all.
    await ctx.db.update(schema.organizations).set({ taxNumber: null }).where(eq(schema.organizations.id, (await organization()).id));
    const before = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(before.body.find((b: any) => b.id === seed.brandId).organizationTaxNumber).toBeNull();

    await ctx.db.update(schema.organizations).set({ taxNumber: '512-345-678' }).where(eq(schema.organizations.id, (await organization()).id));
    const after = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(after.body.find((b: any) => b.id === seed.brandId).organizationTaxNumber).toBe('512-345-678');

    // And the profile patch hands it back too, so a screen that saves the block does not lose the field it did not send.
    const patched = await patch({ registryNumber: '123456' });
    expect(patched.body.organizationTaxNumber).toBe('512-345-678');
  });

  it('refuses a country the platform does not list, and writes nothing', async () => {
    await patch({ registryNumber: '777' });
    const res = await patch({ countryCode: 'ZZ' });
    expect(res.status).toBe(400);
    const org = await organization();
    // The registry number written a moment ago is still there: the refusal is of the whole request's country,
    // not a partial write that left the row half updated.
    expect(org.registryNumber).toBe('777');
    expect(org.countryCode).not.toBe('ZZ');
  });

  it('clears a field with null and with an empty string, and reports null rather than an empty value', async () => {
    await patch({ countryCode: 'EG', registryNumber: '123456' });
    const clearedNumber = await patch({ registryNumber: '' });
    expect(clearedNumber.body.organizationRegistryNumber).toBeNull();
    const clearedCountry = await patch({ countryCode: null });
    expect(clearedCountry.body.organizationCountryCode).toBeNull();

    const org = await organization();
    expect(org.registryNumber).toBeNull();
    expect(org.countryCode).toBeNull();
  });

  it('keeps the new fields away from a brand staff role', async () => {
    const res = await request(ctx.http())
      .patch('/v1/brand/profile')
      .set(headers(seed.staffToken, seed.brandId))
      .send({ registryNumber: '999' });
    expect(res.status).toBe(403);
    const org = await organization();
    expect(org.registryNumber).not.toBe('999');
  });

  it('stores the logo key an upload of this brand minted, and refuses another brand’s key', async () => {
    const uploaded = await request(ctx.http())
      .post('/v1/brand/uploads/object')
      .query({ area: 'logo' })
      .set(asOwner())
      .attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' });
    expect(uploaded.status).toBe(201);
    // The area is part of the key, so an operator looking at the bucket can tell a logo from a receipt.
    expect(uploaded.body.key.startsWith(`brands/${seed.brandId}/logo/`)).toBe(true);

    const saved = await patch({ logoKey: uploaded.body.key });
    expect(saved.status).toBe(200);
    expect(saved.body.logoKey).toBe(uploaded.body.key);
    expect((await organization()).logoKey).toBe(uploaded.body.key);

    // A key under another brand's prefix is somebody else's object; storing it would hand this brand a link
    // to bytes it does not own.
    const foreign = `brands/00000000-0000-4000-8000-000000000000/logo/1-abc-logo.png`;
    const refused = await patch({ logoKey: foreign });
    expect(refused.status).toBe(400);
    expect((await organization()).logoKey).toBe(uploaded.body.key);

    const cleared = await patch({ logoKey: null });
    expect(cleared.body.logoKey).toBeNull();
  });
});
