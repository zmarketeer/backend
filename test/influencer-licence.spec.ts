import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Her licence document: the door that carries the bytes, and the submit that puts it on her profile.
 *
 * The licence is the one part of her professional information she cannot simply declare. She shows the
 * paper; the issuer, the number and the expiry are recorded by whoever verifies it. So this file is about
 * the document only - it is written under her own id, it is refused when it is not a document, and it
 * comes back to her as a short-lived link rather than a key.
 */
const licenceRoot = await mkdtemp(join(tmpdir(), 'influencer-licence-'));
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY;
delete process.env.S3_SECRET_KEY;
delete process.env.S3_PUBLIC_BASE_URL;
process.env.STORAGE_LOCAL_DIR = licenceRoot;

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const asHer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);
afterAll(async () => {
  await ctx.close();
});

const upload = (buffer: Buffer, contentType: string, filename = 'licence.pdf') =>
  request(ctx.http()).post('/v1/influencer/me/licence/object').set(asHer()).attach('file', buffer, { filename, contentType });

const submit = (key: string) => request(ctx.http()).put('/v1/influencer/me/licence').set(asHer()).send({ key });

describe('her licence document', () => {
  it('writes the scan under her own id and puts it on her profile', async () => {
    const bytes = Buffer.alloc(128, 9);
    const uploaded = await upload(bytes, 'application/pdf').expect(201);
    expect(uploaded.body.key.startsWith(`influencers/${seed.influencerProfileId}/licence/`)).toBe(true);
    expect(uploaded.body.key.endsWith('.pdf')).toBe(true);
    // Really written: the submit looks the object up rather than trusting the key.
    expect((await readFile(join(licenceRoot, uploaded.body.key))).length).toBe(bytes.length);

    const saved = await submit(uploaded.body.key).expect(200);
    // The document comes back as a link, and the stored key is not a field of the response. (The key does
    // appear inside the signed URL - a presigned link names the object - which is why the check is for the
    // field rather than for the string.)
    expect(saved.body.licenseDocumentUrl).toBeTruthy();
    expect(saved.body).not.toHaveProperty('licenseDocumentKey');

    const [row] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, seed.influencerProfileId));
    expect(row.licenseDocumentKey).toBe(uploaded.body.key);
  });

  it('accepts a photo of the paper, and refuses a type that is not a document', async () => {
    await upload(Buffer.alloc(64, 2), 'image/jpeg', 'licence.jpg').expect(201);
    const refused = await upload(Buffer.alloc(64, 3), 'image/gif', 'licence.gif').expect(415);
    expect(refused.body.code).toBe('LICENCE_TYPE_NOT_ALLOWED');
  });

  it('refuses a key that is not hers, and a key nobody uploaded to', async () => {
    const theirs = `influencers/00000000-0000-4000-8000-000000000000/licence/${'a'.repeat(8)}.pdf`;
    const notHers = await submit(theirs).expect(400);
    expect(notHers.body.code).toBe('LICENCE_INVALID_KEY');

    const ghost = `influencers/${seed.influencerProfileId}/licence/nothing-here.pdf`;
    const missing = await submit(ghost).expect(404);
    expect(missing.body.code).toBe('LICENCE_KEY_NOT_FOUND');
  });

  it('still refuses to let her declare the licence itself, whatever she sends', async () => {
    // The document is hers to show; the claim is not hers to make. A licence category or an expiry she sends
    // on the profile patch is stripped, and the stored answers stay where the operator left them.
    await ctx.db
      .update(schema.influencers)
      .set({ hasLicense: false, licenseCategory: null, licenseIssuer: null, licenseExpiresOn: null })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const patched = await request(ctx.http())
      .patch('/v1/influencer/me')
      .set(asHer())
      .send({ hasLicense: true, licenseCategory: 'ADVERTISING_COMPANY', licenseIssuer: 'وزارة الإعلام', licenseExpiresOn: '2030-01-01' })
      .expect(200);
    expect(patched.body.hasLicense).toBe(false);
    expect(patched.body.licenseCategory).toBeNull();
    expect(patched.body.licenseIssuer).toBeNull();
  });
});
