import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localWrite } from '../src/modules/storage/local-storage.js';
import { DEFAULT_SETTINGS } from '../src/modules/platform/settings.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Her own profile photo: the ticket the app asks for, the key it submits, and the two doors that set and
 * remove it.
 *
 * The object store is switched off and a directory stands in for it, the same way the coverage media spec
 * does it: a presigned URL to a bucket that does not exist cannot prove a file was written.
 */
const photoRoot = await mkdtemp(join(tmpdir(), 'influencer-photo-'));
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY;
delete process.env.S3_SECRET_KEY;
delete process.env.S3_PUBLIC_BASE_URL;
process.env.STORAGE_LOCAL_DIR = photoRoot;

const MAX_BYTES = DEFAULT_SETTINGS.uploads.chatAttachmentMaxMb * 1024 * 1024;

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

const askTicket = (body: Record<string, unknown>) =>
  request(ctx.http()).post('/v1/influencer/profile/photo/ticket').set(asHer()).send(body);

const submitKey = (key: string) => request(ctx.http()).put('/v1/influencer/me/photo').set(asHer()).send({ key });

describe('the ticket for her own photo', () => {
  it('names a key under her own id and states the limits up front', async () => {
    const res = await askTicket({ contentType: 'image/jpeg', byteSize: 184_320 }).expect(200);
    expect(res.body.method).toBe('PUT');
    expect(res.body.key.startsWith(`influencers/${seed.influencerProfileId}/photo/`)).toBe(true);
    expect(res.body.key.endsWith('.jpg')).toBe(true);
    expect(res.body.maxBytes).toBe(MAX_BYTES);
    expect(res.body.allowedTypes).toEqual(['image/jpeg', 'image/png', 'image/webp']);
    // Fifteen minutes, the number the app contract states.
    const ttl = Date.parse(res.body.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(14 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  it('refuses a type that is not a picture, with the sentence she reads', async () => {
    const res = await askTicket({ contentType: 'image/gif', byteSize: 1024 }).expect(415);
    expect(res.body.code).toBe('PHOTO_TYPE_NOT_ALLOWED');
    expect(res.body.message).toContain('JPG');
  });

  it('refuses a file over the ceiling before she spends the upload', async () => {
    const res = await askTicket({ contentType: 'image/png', byteSize: MAX_BYTES + 1 }).expect(413);
    expect(res.body.code).toBe('PHOTO_TOO_LARGE');
  });
});

describe('setting and removing her photo', () => {
  it('refuses a key outside her own prefix', async () => {
    const other = '00000000-0000-4000-8000-000000000000';
    const res = await submitKey(`influencers/${other}/photo/11111111-1111-4111-8111-111111111111.jpg`).expect(400);
    expect(res.body.code).toBe('PHOTO_INVALID_KEY');
  });

  it('refuses a key nobody ever uploaded to', async () => {
    const res = await submitKey(`influencers/${seed.influencerProfileId}/photo/22222222-2222-4222-8222-222222222222.jpg`).expect(404);
    expect(res.body.code).toBe('PHOTO_KEY_NOT_FOUND');
  });

  it('round-trips a photo: ticket, bytes, submit, read, remove', async () => {
    const minted = await askTicket({ contentType: 'image/png', byteSize: 64 }).expect(200);
    await localWrite(minted.body.key, Buffer.alloc(64, 7));

    const set = await submitKey(minted.body.key).expect(200);
    expect(typeof set.body.avatarUrl).toBe('string');
    expect(set.body.avatarUrl.length).toBeGreaterThan(0);
    expect(Date.parse(set.body.avatarExpiresAt)).toBeGreaterThan(Date.now());
    // The stored key never leaves the server.
    expect(set.body.photoKey).toBeUndefined();

    const me = await request(ctx.http()).get('/v1/influencer/me').set(asHer()).expect(200);
    expect(typeof me.body.avatarUrl).toBe('string');
    expect(me.body.photoKey).toBeUndefined();
    expect(Array.isArray(me.body.accounts)).toBe(true);

    const removed = await request(ctx.http()).delete('/v1/influencer/me/photo').set(asHer()).expect(200);
    expect(removed.body.avatarUrl).toBeNull();
    expect(removed.body.avatarExpiresAt).toBeNull();

    const again = await request(ctx.http()).get('/v1/influencer/me').set(asHer()).expect(200);
    expect(again.body.avatarUrl).toBeNull();
  });

  it('answers plainly when there is no photo to remove', async () => {
    const res = await request(ctx.http()).delete('/v1/influencer/me/photo').set(asHer()).expect(404);
    expect(res.body.code).toBe('PROFILE_PHOTO_MISSING');
  });
});

/**
 * The door the web app uses: the bytes posted to the API, written by the server.
 *
 * A browser cannot PUT at the private bucket - it answers a preflight from the app's origin with "CORS
 * not configured for this bucket" - so the same checks run here and the server writes the object.
 */
const UPLOAD_BYTES = DEFAULT_SETTINGS.uploads.maxUploadMb * 1024 * 1024;
const uploadObject = (buffer: Buffer, contentType: string) =>
  request(ctx.http())
    .post('/v1/influencer/profile/photo/object')
    .set(asHer())
    .attach('file', buffer, { filename: 'me.jpg', contentType });

describe('the photo door that carries the bytes itself', () => {
  it('writes the photo and answers with a key the submit accepts', async () => {
    const bytes = Buffer.alloc(96, 4);
    const res = await uploadObject(bytes, 'image/jpeg').expect(201);
    expect(res.body.key.startsWith(`influencers/${seed.influencerProfileId}/photo/`)).toBe(true);
    expect(res.body.key.endsWith('.jpg')).toBe(true);
    expect(res.body.bytes).toBe(bytes.length);
    // Really written: setPhoto looks the object up in the store rather than trusting the key.
    expect((await readFile(join(photoRoot, res.body.key))).length).toBe(bytes.length);
    const set = await submitKey(res.body.key).expect(200);
    expect(set.body.avatarUrl).toBeTruthy();
  });

  it('refuses a type that is not a picture, in the sentence the ticket uses', async () => {
    const res = await uploadObject(Buffer.alloc(64, 1), 'image/gif').expect(415);
    expect(res.body.code).toBe('PHOTO_TYPE_NOT_ALLOWED');
    expect(res.body.message).toContain('JPG');
  });

  it('refuses one over the ceiling the API writes with, and names that number', async () => {
    const res = await uploadObject(Buffer.alloc(UPLOAD_BYTES + 1, 1), 'image/jpeg').expect(413);
    expect(res.body.code).toBe('PHOTO_TOO_LARGE');
    expect(res.body.message).toContain(String(Math.round(UPLOAD_BYTES / (1024 * 1024))));
  });

  it('refuses a request with no file in it', async () => {
    const res = await request(ctx.http()).post('/v1/influencer/profile/photo/object').set(asHer()).expect(400);
    expect(res.body.message).toContain('No file');
  });
});
