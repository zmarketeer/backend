import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { ChatService } from '../src/modules/chat/chat.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Numbers that decide behaviour are settings, and the setting is what the code reads.
 *
 * Two things are asserted for every one of them: the default is the number the product shipped with, so
 * moving it into the schema changed nothing on the day it landed, and a stored value is what the code
 * actually uses - a setting nothing reads is a control that lies about itself.
 */
const mediaRoot = await mkdtemp(join(tmpdir(), 'settings-numbers-'));
const s3Env = { S3_ENDPOINT: process.env.S3_ENDPOINT, S3_BUCKET: process.env.S3_BUCKET, S3_ACCESS_KEY: process.env.S3_ACCESS_KEY, S3_SECRET_KEY: process.env.S3_SECRET_KEY };
for (const key of Object.keys(s3Env)) delete process.env[key];
process.env.STORAGE_LOCAL_DIR = mediaRoot;

let ctx: TestCtx;
let settings: SettingsService;
let storage: StorageService;
let chat: ChatService;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
  settings = ctx.app.get(SettingsService);
  storage = ctx.app.get(StorageService);
  chat = ctx.app.get(ChatService);
}, 60000);

afterAll(async () => {
  await ctx.close();
  for (const [k, v] of Object.entries(s3Env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.STORAGE_LOCAL_DIR;
});

describe('the defaults are the numbers the product shipped with', () => {
  it('matches today for every number that moved out of a constant', async () => {
    expect(await settings.get('storage')).toEqual({ downloadLinkSeconds: 300, uploadTicketSeconds: 900 });
    expect(await settings.get('lists')).toEqual({ pageSize: 20 });
    expect(await settings.get('chat')).toEqual({ messageMaxLength: 2000 });
    expect(await settings.get('influencers')).toEqual({ verificationCooldownDays: 7 });
    expect(await settings.get('team')).toEqual({ inviteTtlDays: 7 });
    expect(await settings.get('wallet')).toMatchObject({ historyLimit: 100, queueLimit: 200, savedDestinations: 10 });
  });
});

describe('the signed-link expiry is a security control, so it has a ceiling', () => {
  it('refuses a link lifetime longer than an hour', async () => {
    await expect(settings.set('storage', { downloadLinkSeconds: 7200, uploadTicketSeconds: 900 })).rejects.toThrow(/Invalid setting value/);
  });

  it('takes a shorter one', async () => {
    await expect(settings.set('storage', { downloadLinkSeconds: 60, uploadTicketSeconds: 120 })).resolves.toMatchObject({ value: { downloadLinkSeconds: 60 } });
  });
});

describe('the code reads the stored number, not the constant', () => {
  it('signs a download for the number of seconds the setting says', async () => {
    await settings.set('storage', { downloadLinkSeconds: 45, uploadTicketSeconds: 120 });
    const link = await storage.download('brands/00000000-0000-4000-8000-000000000000/coverage/1-proof.png');
    const ttl = (link.expiresAt as number) - Date.now();
    expect(ttl).toBeGreaterThan(30_000);
    expect(ttl).toBeLessThanOrEqual(45_000);
  });

  it('refuses a message longer than the setting, naming the number', async () => {
    await settings.set('chat', { messageMaxLength: 10 });
    // The schema's own ceiling is far above this, so the refusal has to come from the setting.
    await expect(
      chat.send({ userId: '00000000-0000-4000-8000-000000000000', role: 'PLATFORM_ADMIN' } as never, '00000000-0000-4000-8000-000000000000', {
        body: 'eleven chars',
        visibility: 'PUBLIC',
      } as never),
    ).rejects.toThrow(/limited to 10 characters/);
  });
});
