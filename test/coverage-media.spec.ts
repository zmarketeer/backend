import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '../src/db/db.js';
import { localWrite } from '../src/modules/storage/local-storage.js';
import { DEFAULT_SETTINGS } from '../src/modules/platform/settings.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The server half of coverage media: the door the app asks for before it uploads a file, and the two doors
 * that sign a link back to it — hers and the brand's.
 *
 * The object store is switched off for this file and a directory stands in for it, the same way the chat
 * attachment spec does it: a presigned URL to a bucket that does not exist cannot prove a file was written.
 */
const mediaRoot = await mkdtemp(join(tmpdir(), 'coverage-media-'));
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY;
delete process.env.S3_SECRET_KEY;
delete process.env.S3_PUBLIC_BASE_URL;
process.env.STORAGE_LOCAL_DIR = mediaRoot;

const MAX_BYTES = DEFAULT_SETTINGS.uploads.chatAttachmentMaxMb * 1024 * 1024;

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const asHer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });
const asBrand = () => ({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': seed.brandId });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);
afterAll(async () => {
  await ctx.close();
});

/**
 * An invitation that is both this influencer's and this brand's, at the point where coverage can arrive.
 *
 * Both halves matter: the upload door checks the invitation is hers, and the brand's read door checks the
 * campaign is that brand's. A fixture that satisfied only one of them would prove one door and skip the other.
 */
async function checkedInInvitation() {
  // The pair the seed already left is the one both doors accept: this influencer, on this brand's campaign.
  const [row] = await ctx.db
    .select({ invitation: schema.invitations })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(and(eq(schema.campaigns.brandId, seed.brandId), eq(schema.invitations.influencerId, seed.influencerProfileId)))
    .limit(1);
  if (!row) throw new Error('the seed left no invitation for this brand');
  await ctx.db.delete(schema.coverages).where(eq(schema.coverages.invitationId, row.invitation.id));
  await ctx.db
    .update(schema.invitations)
    .set({ executionStatus: 'CHECKED_IN', influencerId: seed.influencerProfileId })
    .where(eq(schema.invitations.id, row.invitation.id));
  return { ...row.invitation, influencerId: seed.influencerProfileId, executionStatus: 'CHECKED_IN' as const };
}

const ticket = (invitationId: string, body: Record<string, unknown>) =>
  request(ctx.http()).post(`/v1/influencer/invitations/${invitationId}/coverages/media`).set(asHer()).send(body);

describe('the upload door for coverage media', () => {
  it('mints an upload under the invitation, with the limits stated up front', async () => {
    const invitation = await checkedInInvitation();
    const res = await ticket(invitation.id, { contentType: 'image/png', byteSize: 2048 }).expect(201);
    expect(res.body.method).toBe('PUT');
    expect(res.body.key.startsWith(`coverages/${invitation.id}/`)).toBe(true);
    expect(res.body.key.endsWith('.png')).toBe(true);
    expect(res.body.maxBytes).toBe(MAX_BYTES);
    expect(res.body.allowedTypes).toContain('video/mp4');
    expect(Date.parse(res.body.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('refuses a type a phone could send but a coverage cannot be', async () => {
    const invitation = await checkedInInvitation();
    const res = await ticket(invitation.id, { contentType: 'application/pdf', byteSize: 1024 }).expect(400);
    expect(res.body.code).toBe('COVERAGE_TYPE_REFUSED');
    expect(res.body.message).toContain('صورة');
  });

  it('refuses a file over the ceiling, before the person spends five minutes uploading it', async () => {
    const invitation = await checkedInInvitation();
    const res = await ticket(invitation.id, { contentType: 'video/mp4', byteSize: MAX_BYTES + 1 }).expect(400);
    expect(res.body.code).toBe('COVERAGE_TOO_LARGE');
  });

  it('refuses before the visit was checked in, so a link cannot get around that rule', async () => {
    const invitation = await checkedInInvitation();
    await ctx.db.update(schema.invitations).set({ executionStatus: 'BOOKED' }).where(eq(schema.invitations.id, invitation.id));
    await ticket(invitation.id, { contentType: 'image/png', byteSize: 1024 }).expect(403);
  });

  it('refuses an invitation that is not hers', async () => {
    const invitation = await checkedInInvitation();
    const other = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(other.length).toBe(1);
    const stranger = await request(ctx.http())
      .post(`/v1/influencer/invitations/00000000-0000-4000-8000-000000000000/coverages/media`)
      .set(asHer())
      .send({ contentType: 'image/png', byteSize: 1024 })
      .expect(404);
    expect(stranger.body.message).toContain('Invitation not found');
  });
});

describe('reading coverage media back', () => {
  it('gives her a signed link to the file she submitted, and gives the brand one too', async () => {
    const invitation = await checkedInInvitation();
    const minted = await ticket(invitation.id, { contentType: 'image/png', byteSize: 64 }).expect(201);
    await localWrite(minted.body.key, Buffer.alloc(64, 3));

    const submitted = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitation.id}/coverages`)
      .set(asHer())
      .send({ platform: 'INSTAGRAM', format: 'STORY', mediaKey: minted.body.key })
      .expect(201);

    const hers = await request(ctx.http()).get(`/v1/influencer/coverages/${submitted.body.id}/media`).set(asHer()).expect(200);
    expect(hers.body.key).toBe(minted.body.key);
    expect(hers.body.public).toBe(false);
    expect(Date.parse(hers.body.expiresAt)).toBeGreaterThan(Date.now());

    const brands = await request(ctx.http()).get(`/v1/brand/coverages/${submitted.body.id}/media`).set(asBrand()).expect(200);
    expect(brands.body.key).toBe(minted.body.key);
  });

  it('answers plainly when the deliverable is a published link and there is no file', async () => {
    const invitation = await checkedInInvitation();
    const submitted = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitation.id}/coverages`)
      .set(asHer())
      .send({ platform: 'INSTAGRAM', format: 'STORY', url: 'https://example.com/story' })
      .expect(201);
    const res = await request(ctx.http()).get(`/v1/influencer/coverages/${submitted.body.id}/media`).set(asHer()).expect(404);
    expect(res.body.code).toBe('COVERAGE_HAS_NO_MEDIA');
  });
});

/**
 * The other door to the same place: the bytes posted to the API, for the web app.
 *
 * It exists because a browser cannot PUT to the private bucket - the bucket answers a preflight from
 * the app's origin with "CORS not configured for this bucket" - so the server writes the file instead.
 * The checks are the ticket's own checks, so these tests assert the same refusals, then that what the
 * server wrote is an object the submit and the read accept.
 */
const UPLOAD_BYTES = DEFAULT_SETTINGS.uploads.maxUploadMb * 1024 * 1024;
const objectUpload = (invitationId: string, buffer: Buffer, contentType: string) =>
  request(ctx.http())
    .post(`/v1/influencer/invitations/${invitationId}/coverages/media/object`)
    .set(asHer())
    .attach('file', buffer, { filename: 'story.png', contentType });

describe('the upload door that carries the bytes itself', () => {
  it('writes the file and answers with a key the submit accepts', async () => {
    const invitation = await checkedInInvitation();
    const bytes = Buffer.alloc(128, 7);
    const res = await objectUpload(invitation.id, bytes, 'image/png').expect(201);
    expect(res.body.key.startsWith(`coverages/${invitation.id}/`)).toBe(true);
    expect(res.body.key.endsWith('.png')).toBe(true);
    expect(res.body.bytes).toBe(bytes.length);
    // Really written, not just named: the submit reads the object back rather than trusting the key.
    expect((await readFile(join(mediaRoot, res.body.key))).length).toBe(bytes.length);

    await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitation.id}/coverages`)
      .set(asHer())
      .send({ platform: 'INSTAGRAM', format: 'STORY', mediaKey: res.body.key })
      .expect(201);
  });

  it('refuses a type a coverage cannot be, in the same sentence the ticket uses', async () => {
    const invitation = await checkedInInvitation();
    const res = await objectUpload(invitation.id, Buffer.alloc(64, 1), 'application/pdf').expect(400);
    expect(res.body.code).toBe('COVERAGE_TYPE_REFUSED');
    expect(res.body.message).toContain('صورة');
  });

  it('refuses a file over the ceiling the API writes with, and names that number', async () => {
    const invitation = await checkedInInvitation();
    const res = await objectUpload(invitation.id, Buffer.alloc(UPLOAD_BYTES + 1, 1), 'image/png').expect(413);
    expect(res.body.code).toBe('COVERAGE_TOO_LARGE');
    expect(res.body.message).toContain(String(Math.round(UPLOAD_BYTES / (1024 * 1024))));
  });

  it('refuses before the visit was checked in', async () => {
    const invitation = await checkedInInvitation();
    await ctx.db.update(schema.invitations).set({ executionStatus: 'BOOKED' }).where(eq(schema.invitations.id, invitation.id));
    await objectUpload(invitation.id, Buffer.alloc(64, 1), 'image/png').expect(403);
  });

  it('refuses an invitation that is not hers', async () => {
    await objectUpload('00000000-0000-4000-8000-000000000000', Buffer.alloc(64, 1), 'image/png').expect(404);
  });

  it('refuses a request with no file in it', async () => {
    const invitation = await checkedInInvitation();
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitation.id}/coverages/media/object`)
      .set(asHer())
      .expect(400);
    expect(res.body.message).toContain('No file');
  });
});
