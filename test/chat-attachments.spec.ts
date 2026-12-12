import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, ne } from 'drizzle-orm';
import { mkdtemp, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '../src/db/db.js';
import { localPath, localWrite } from '../src/modules/storage/local-storage.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { DEFAULT_SETTINGS } from '../src/modules/platform/settings.service.js';

/** The chat attachment ceiling the platform ships with, in bytes: the setting, not a constant. */
const CHAT_MAX_BYTES = DEFAULT_SETTINGS.uploads.chatAttachmentMaxMb * 1024 * 1024;
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Attachments, end to end on the filesystem driver: the door that mints an upload inside a thread,
 * the message that names the key, the door that reads it back, and the campaign strip that shares
 * the message's reference rule.
 *
 * The object store the rest of the suite signs against is switched off for this file and a directory
 * stands in for it, because a presigned URL to a bucket that does not exist cannot prove that a file
 * was written. `loadConfig` reads the environment on every call, so this reaches the app.
 */
const mediaRoot = await mkdtemp(join(tmpdir(), 'chat-media-'));
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY;
delete process.env.S3_SECRET_KEY;
delete process.env.S3_PUBLIC_BASE_URL;
process.env.STORAGE_LOCAL_DIR = mediaRoot;

let ctx: TestCtx;
let adminToken: string;
let influencerToken: string;
let ownerToken: string;
let glowOwnerToken: string;
let brandId: string;
let glowBrandId: string;
let influencerProfileId: string;

const asInfluencer = () => ({ Authorization: `Bearer ${influencerToken}` });
const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });
const asBrand = (brand: string, token = ownerToken) => ({ Authorization: `Bearer ${token}`, 'X-Brand-Id': brand });

/** A thread between the seeded brand and the seeded influencer, which is where a file is sent. */
async function thread(): Promise<string> {
  const opened = await request(ctx.http())
    .post(`/v1/brand/conversations/with/${influencerProfileId}`)
    .set(asBrand(brandId))
    .send({});
  expect(opened.status).toBe(201);
  return opened.body.id;
}

async function presign(conversationId: string, body: Record<string, unknown>) {
  return request(ctx.http())
    .post(`/v1/brand/conversations/${conversationId}/attachments/presign`)
    .set(asBrand(brandId))
    .send(body);
}

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  adminToken = s.adminToken;
  influencerToken = s.influencerToken;
  ownerToken = s.ownerToken;
  glowOwnerToken = s.glowOwnerToken;
  brandId = s.brandId;
  glowBrandId = s.mixedCurrencyBrandId;
  influencerProfileId = s.influencerProfileId;
}, 60000);

afterAll(async () => {
  await ctx.close();
});

describe('the door that mints an upload', () => {
  it('mints a key inside the thread, and states the limits it will be held to', async () => {
    const id = await thread();
    const res = await presign(id, { fileName: 'إثبات التحويل.png', contentType: 'image/png', byteSize: 2048 });
    expect(res.status).toBe(201);
    expect(res.body.key.startsWith(`conversations/${id}/`)).toBe(true);
    // The name is kept as a suffix, cleaned: a key is not a place for a path.
    expect(res.body.key.endsWith('.png')).toBe(true);
    expect(res.body.method).toBe('PUT');
    expect(res.body.maxBytes).toBe(DEFAULT_SETTINGS.uploads.chatAttachmentMaxMb * 1024 * 1024);
    expect(res.body.allowedTypes).toContain('image/png');
    expect(res.body.url).toContain('/v1/storage/local/');
  });

  it('refuses a type the allowlist does not name, and a file over the ceiling', async () => {
    const id = await thread();
    const type = await presign(id, { fileName: 'page.html', contentType: 'text/html', byteSize: 10 });
    expect(type.status).toBe(400);

    const big = await presign(id, { fileName: 'clip.mp4', contentType: 'video/mp4', byteSize: CHAT_MAX_BYTES + 1 });
    expect(big.status).toBe(400);
  });

  it('refuses a thread the caller is not a side of', async () => {
    const id = await thread();
    const res = await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/attachments/presign`)
      .set(asBrand(glowBrandId, glowOwnerToken))
      .send({ fileName: 'proof.png', contentType: 'image/png', byteSize: 100 });
    // Not found rather than forbidden: an id somebody may not use is not confirmed to exist.
    expect(res.status).toBe(404);
  });
});

describe('sending one attachment with a message', () => {
  it('stores what the object is, not what the sender said it was', async () => {
    const id = await thread();
    const ticket = await presign(id, { fileName: 'receipt.png', contentType: 'image/png', byteSize: 1024 });
    await localWrite(ticket.body.key, Buffer.alloc(1024, 7));

    const sent = await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/messages`)
      .set(asBrand(brandId))
      // No words at all: a file is a whole message.
      .send({ body: '', attachment: { key: ticket.body.key, name: 'receipt.png' } });
    expect(sent.status).toBe(201);
    expect(sent.body.body).toBe('');
    expect(sent.body.attachment).toEqual({
      key: ticket.body.key,
      name: 'receipt.png',
      // The filesystem driver keeps no content type, so the type comes from the name; the size is
      // read from the file itself, which is the part a client could otherwise lie about.
      mime: 'image/png',
      bytes: 1024,
      durationSeconds: null,
    });

    // The list row can draw a paperclip instead of an empty line.
    const list = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand(brandId));
    const row = list.body.items.find((item: any) => item.id === id);
    expect(row.lastMessage.hasAttachment).toBe(true);

    // And the thread reads it back as part of the message.
    const page = await request(ctx.http()).get(`/v1/brand/conversations/${id}/messages`).set(asBrand(brandId));
    expect(page.body.items.at(-1).attachment.key).toBe(ticket.body.key);
  });

  it('refuses a message with neither words nor an attachment', async () => {
    const id = await thread();
    const res = await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/messages`)
      .set(asBrand(brandId))
      .send({ body: '   ' });
    expect(res.status).toBe(400);
  });

  it('refuses a key another thread minted', async () => {
    const mine = await thread();
    const other = await request(ctx.http())
      .post(`/v1/brand/conversations/with/${influencerProfileId}`)
      .set(asBrand(glowBrandId, glowOwnerToken))
      .send({});
    const theirs = await request(ctx.http())
      .post(`/v1/brand/conversations/${other.body.id}/attachments/presign`)
      .set(asBrand(glowBrandId, glowOwnerToken))
      .send({ fileName: 'other.png', contentType: 'image/png', byteSize: 10 });
    await localWrite(theirs.body.key, Buffer.alloc(10));

    const res = await request(ctx.http())
      .post(`/v1/brand/conversations/${mine}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'شوفوا الملف', attachment: { key: theirs.body.key, name: 'other.png' } });
    expect(res.status).toBe(400);
  });

  it('refuses a key nothing was ever uploaded to', async () => {
    const id = await thread();
    const res = await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'الملف', attachment: { key: `conversations/${id}/1700000000000-abc-missing.png`, name: 'missing.png' } });
    expect(res.status).toBe(400);
  });

  it('refuses a file over the ceiling even though the ticket was minted for a small one', async () => {
    const id = await thread();
    const ticket = await presign(id, { fileName: 'clip.mp4', contentType: 'video/mp4', byteSize: 1024 });
    // A presigned PUT cannot stop a client from sending more than it declared, which is why the
    // object is measured again here.
    await localWrite(ticket.body.key, Buffer.alloc(1));
    await truncate(localPath(ticket.body.key), CHAT_MAX_BYTES + 1);

    const res = await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'الفيديو', attachment: { key: ticket.body.key, name: 'clip.mp4' } });
    expect(res.status).toBe(400);
  });
});

describe('the door that reads one attachment', () => {
  it('signs a short-lived link for a side of the thread', async () => {
    const id = await thread();
    const ticket = await presign(id, { fileName: 'proof.png', contentType: 'image/png', byteSize: 32 });
    await localWrite(ticket.body.key, Buffer.alloc(32));

    const asBrandRes = await request(ctx.http())
      .get(`/v1/brand/conversations/${id}/attachments`)
      .query({ key: ticket.body.key })
      .set(asBrand(brandId));
    expect(asBrandRes.status).toBe(200);
    expect(asBrandRes.body.url).toContain('/v1/storage/local/');
    expect(asBrandRes.body.key).toBe(ticket.body.key);

    // The influencer is the other side, so the same key opens for her.
    const asInfluencerRes = await request(ctx.http())
      .get(`/v1/influencer/conversations/${id}/attachments`)
      .query({ key: ticket.body.key })
      .set(asInfluencer());
    expect(asInfluencerRes.status).toBe(200);
  });

  it('refuses a key from another thread, and a reader who is not a side of this one', async () => {
    const id = await thread();
    const elsewhere = await presign(id, { fileName: 'x.png', contentType: 'image/png', byteSize: 8 });

    const wrongThread = await request(ctx.http())
      .get(`/v1/influencer/conversations/${id}/attachments`)
      .query({ key: `conversations/${'00000000-0000-4000-8000-000000000000'}/x.png` })
      .set(asInfluencer());
    expect(wrongThread.status).toBe(404);

    const stranger = await request(ctx.http())
      .get(`/v1/brand/conversations/${id}/attachments`)
      .query({ key: elsewhere.body.key })
      .set(asBrand(glowBrandId, glowOwnerToken));
    expect(stranger.status).toBe(404);
  });

  it('signs even when the deployment has a public object host', async () => {
    const id = await thread();
    const storage = ctx.app.get(StorageService);
    // A public host would make a private thread's file permanent and readable by anyone who ever
    // meets the link, so the chat door must ignore it and sign.
    process.env.S3_ENDPOINT = 'https://r2.test.example';
    process.env.S3_BUCKET = 'test-bucket';
    process.env.S3_ACCESS_KEY = 'test-key';
    process.env.S3_SECRET_KEY = 'test-secret';
    process.env.S3_PUBLIC_BASE_URL = 'https://cdn.test.example';
    try {
      const object = await storage.downloadForConversation(id, `conversations/${id}/1700000000000-abc-proof.png`);
      expect(object.url).not.toContain('cdn.test.example');
      expect(object.url).toContain('X-Amz-Signature');
      expect(object.public).toBe(false);
    } finally {
      delete process.env.S3_ENDPOINT;
      delete process.env.S3_BUCKET;
      delete process.env.S3_ACCESS_KEY;
      delete process.env.S3_SECRET_KEY;
      delete process.env.S3_PUBLIC_BASE_URL;
    }
  });
});

describe('the campaign a thread is about', () => {
  it('names the campaign its latest referenced message resolves to, and filters on it', async () => {
    const [invitation] = await ctx.db
      .select({
        id: schema.invitations.id,
        campaignId: schema.invitations.campaignId,
        influencerId: schema.invitations.influencerId,
        campaignName: schema.campaigns.name,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.campaigns.brandId, brandId))
      .limit(1);
    expect(invitation).toBeTruthy();

    const opened = await request(ctx.http())
      .post(`/v1/brand/conversations/with/${invitation.influencerId}`)
      .set(asBrand(brandId))
      .send({});
    expect(opened.status).toBe(201);
    const id = opened.body.id;

    // A thread nobody has referenced anything in has no strip, rather than a guessed campaign.
    const before = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand(brandId));
    expect(before.body.items.find((item: any) => item.id === id).campaign).toBeNull();

    // A coverage resolves through its invitation to the campaign, and an invitation names its own.
    const [coverage] = await ctx.db
      .select({ id: schema.coverages.id })
      .from(schema.coverages)
      .where(eq(schema.coverages.invitationId, invitation.id))
      .limit(1);
    const ref = coverage ? { kind: 'COVERAGE', id: coverage.id } : { kind: 'INVITATION', id: invitation.id };

    const sent = await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'بخصوص التغطية دي', ref });
    expect(sent.status).toBe(201);

    const after = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand(brandId));
    const row = after.body.items.find((item: any) => item.id === id);
    expect(row.campaign).toEqual({ id: invitation.campaignId, name: invitation.campaignName });

    const filtered = await request(ctx.http())
      .get('/v1/brand/conversations')
      .query({ campaignId: invitation.campaignId })
      .set(asBrand(brandId));
    expect(filtered.body.items.map((item: any) => item.id)).toContain(id);

    // A campaign this brand never mentioned finds nothing, so the select cannot be answered by a
    // thread that merely exists.
    const [otherCampaign] = await ctx.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(ne(schema.campaigns.brandId, brandId))
      .limit(1);
    const none = await request(ctx.http())
      .get('/v1/brand/conversations')
      .query({ campaignId: otherCampaign.id })
      .set(asBrand(brandId));
    expect(none.body.items.map((item: any) => item.id)).not.toContain(id);
  });

  it('moves the strip when the latest referenced message names another campaign', async () => {
    const campaigns = await ctx.db
      .select({ id: schema.campaigns.id, name: schema.campaigns.name })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.brandId, brandId))
      .limit(2);
    expect(campaigns.length).toBe(2);
    const [first, second] = campaigns;

    const id = await thread();
    await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'الحملة الأولى', ref: { kind: 'CAMPAIGN', id: first.id } });
    await request(ctx.http())
      .post(`/v1/brand/conversations/${id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'الحملة التانية', ref: { kind: 'CAMPAIGN', id: second.id } });

    const list = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand(brandId));
    const row = list.body.items.find((item: any) => item.id === id);
    expect(row.campaign).toEqual({ id: second.id, name: second.name });

    // The strip is the latest word, but the filter still finds the thread under the older campaign:
    // a person looking for what they discussed there is looking at the thread, not at its last line.
    const older = await request(ctx.http())
      .get('/v1/brand/conversations')
      .query({ campaignId: first.id })
      .set(asBrand(brandId));
    expect(older.body.items.map((item: any) => item.id)).toContain(id);
  });
});

describe('staff in a brand thread', () => {
  it('reads the thread and is not a third voice in it', async () => {
    const id = await thread();
    const page = await request(ctx.http()).get(`/v1/admin/conversations/${id}/messages`).set(asAdmin());
    expect(page.status).toBe(200);

    const post = await request(ctx.http())
      .post(`/v1/admin/conversations/${id}/messages`)
      .set(asAdmin())
      .send({ body: 'من الإدارة' });
    expect(post.status).toBe(403);
  });
});
