import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { sealScrapingSecret, secretTailOf } from '../src/modules/social/scraping-secret.js';
import { sealWith } from '../src/common/crypto.js';

/**
 * Which key a row holds, said without opening it.
 *
 * An operator rotating a key has one question the screen used to answer with a blank: is this the row I just
 * changed. The frame draws the answer as `rapid_***8a9f`, so the row carries the last four characters and the
 * read returns them - and only them. The states matter as much as the tail: a row written before the column
 * existed, a credential sealed under a key that is no longer configured, and a deployment with no sealing key
 * at all are three different problems, and a screen that shows one blank cell for all three sends somebody
 * after the wrong one.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const KEY = 'test-provider-credential-key-that-is-long-enough';
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.PROVIDER_CREDENTIAL_KEY = KEY;
  ctx = await createTestApp();
  seed = await seededContext(ctx, 2);
}, 120000);

afterAll(async () => {
  await ctx.close();
  delete process.env.PROVIDER_CREDENTIAL_KEY;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

function providerAnswers() {
  globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ data: { username: 'zmarketeer' } }) }) as unknown as Response) as typeof fetch;
}

async function listRow(label: string) {
  const res = await request(ctx.http()).get('/v1/admin/scraping-accounts').set(asAdmin());
  expect(res.status).toBe(200);
  return res.body.accounts.find((account: { label: string }) => account.label === label);
}

describe('the tail a screen is allowed to draw', () => {
  it('records the last four characters on create, and never the secret itself', async () => {
    providerAnswers();
    const created = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'apify', label: 'tail-on-create', secret: 'live-token-value-8a9f' });
    expect(created.status).toBe(201);

    const [row] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, created.body.id));
    expect(row.secretTail).toBe('8a9f');
    // The sealed value still does not contain the token, and the tail is not the token.
    expect(row.secretSealed).not.toContain('live-token-value-8a9f');
    expect(row.secretTail).not.toBe('live-token-value-8a9f');

    const listed = await listRow('tail-on-create');
    expect(listed.secretTail).toBe('8a9f');
    expect(listed.secretMasked).toBe('apify_***8a9f');
    expect(listed.secretTailState).toBe('RECORDED');

    const all = await request(ctx.http()).get('/v1/admin/scraping-accounts').set(asAdmin());
    expect(JSON.stringify(all.body)).not.toContain('live-token-value-8a9f');
  });

  it('rewrites the tail when the secret is rotated, so a stale tail cannot name the wrong key', async () => {
    providerAnswers();
    const created = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'apify', label: 'tail-rotated', secret: 'first-key-value-a9f1' });
    expect(created.status).toBe(201);

    const rotated = await request(ctx.http())
      .patch(`/v1/admin/scraping-accounts/${created.body.id}`)
      .set(asAdmin())
      .send({ secret: 'second-key-value-1d70' });
    expect(rotated.status).toBe(200);

    const listed = await listRow('tail-rotated');
    expect(listed.secretTail).toBe('1d70');
    expect(listed.secretMasked).toBe('apify_***1d70');
    expect(listed.secretTailState).toBe('RECORDED');
  });

  it('says NOT_RECORDED for a row written before the column existed, rather than a blank cell', async () => {
    // Written the way the table looked before 0104: a sealed secret and no tail, which no migration can supply
    // without opening the secret.
    await ctx.db.insert(schema.scrapingAccounts).values({
      provider: 'apify',
      label: 'tail-missing',
      secretSealed: sealScrapingSecret('legacy-key-value-e4f2'),
    });

    const listed = await listRow('tail-missing');
    expect(listed.secretTailState).toBe('NOT_RECORDED');
    expect(listed.secretTail).toBeNull();
    expect(listed.secretMasked).toBeNull();
    // The credential itself is fine: it opens, it simply has no tail recorded.
    expect(listed.readable).toBe(true);
  });

  it('says UNREADABLE for a credential the configured key does not open, and draws no tail for it', async () => {
    // Sealed under another key: what a restored backup or a rotated PROVIDER_CREDENTIAL_KEY looks like.
    const otherKey = 'provider-credentials:a-completely-different-key-that-is-long-enough';
    await ctx.db.insert(schema.scrapingAccounts).values({
      provider: 'rapidapi',
      label: 'tail-unreadable',
      secretSealed: sealWith(otherKey, 'orphaned-key-value-7b21'),
      secretTail: '7b21',
    });

    const listed = await listRow('tail-unreadable');
    expect(listed.secretTailState).toBe('UNREADABLE');
    // The stale tail is not drawn: it would name a key nobody can spend.
    expect(listed.secretTail).toBeNull();
    expect(listed.secretMasked).toBeNull();
  });

  it('says NOT_VERIFIED for every row when no sealing key is configured', async () => {
    const key = process.env.PROVIDER_CREDENTIAL_KEY;
    delete process.env.PROVIDER_CREDENTIAL_KEY;
    try {
      const listed = await listRow('tail-on-create');
      expect(listed.secretTailState).toBe('NOT_VERIFIED');
      expect(listed.secretTail).toBeNull();
      expect(listed.readable).toBe(false);
    } finally {
      process.env.PROVIDER_CREDENTIAL_KEY = key;
    }
  });

  it('refuses a tail that is not four characters, so the column cannot hold a longer leak', async () => {
    await expect(
      ctx.db.insert(schema.scrapingAccounts).values({
        provider: 'apify',
        label: 'tail-too-long',
        secretSealed: sealScrapingSecret('some-key-value-abcdef'),
        secretTail: 'abcdef',
      }),
    ).rejects.toThrow();
  });
});

describe('secretTailOf', () => {
  it('takes four characters from the end, and refuses to hand back a whole short secret', () => {
    expect(secretTailOf('live-token-value-8a9f')).toBe('8a9f');
    expect(secretTailOf('  padded-value-1d70  ')).toBe('1d70');
    // The create schema holds a secret to eight characters, so this is defence rather than a path a caller has.
    expect(secretTailOf('abc')).toBeNull();
  });
});

