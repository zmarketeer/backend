import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { ScrapingKeyPool } from '../src/modules/social/key-pool.js';
import { ScrapingPoolsService } from '../src/modules/social/scraping-pools.service.js';
import { ScrapingPoolNotifier } from '../src/modules/social/scraping-pool-notifier.js';
import { NotificationsService } from '../src/modules/notifications/notifications.service.js';
import { sealScrapingSecret } from '../src/modules/social/scraping-secret.js';

/**
 * The console's door to the accounts, and the bell that rings when a pool stops answering.
 *
 * The two things pinned here are the ones a person would be misled by if they broke: a key that the
 * provider rejects must not be saved, and a pool that fails must tell the admins once rather than on
 * every call.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const KEY = 'test-provider-credential-key-that-is-long-enough';
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.PROVIDER_CREDENTIAL_KEY = KEY;
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);

afterAll(async () => {
  await ctx.close();
  delete process.env.PROVIDER_CREDENTIAL_KEY;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

function providerAnswers(status: number, body: unknown = { data: { username: 'zmarketeer' } }) {
  globalThis.fetch = (async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response) as typeof fetch;
}

describe('adding a scraping account', () => {
  it('refuses a key the provider rejects, and writes nothing', async () => {
    providerAnswers(401);
    const res = await request(ctx.http()).post('/v1/admin/scraping-accounts').set(asAdmin()).send({ provider: 'apify', label: 'rejected', secret: 'a-dead-token' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('401');
    const rows = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.label, 'rejected'));
    expect(rows).toHaveLength(0);
  });

  it('saves a verified key sealed, and never returns it', async () => {
    providerAnswers(200);
    const created = await request(ctx.http()).post('/v1/admin/scraping-accounts').set(asAdmin()).send({ provider: 'apify', label: 'good-one', secret: 'live-token-value' });
    expect(created.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, created.body.id));
    // The row holds a sealed value, not the token, and the token is not inside the sealed text either.
    expect(row.secretSealed).not.toContain('live-token-value');
    const list = await request(ctx.http()).get('/v1/admin/scraping-accounts').set(asAdmin());
    expect(list.status).toBe(200);
    expect(list.body.sealingKeyPresent).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain('live-token-value');
  });

  it('takes the optional label the dialog promises: absent or blank is generated from the provider and the tail', async () => {
    providerAnswers(200);
    // No label at all, the way the frame says optional and the screen sends nothing.
    const noLabel = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'rapidapi', secret: 'unlabelled-key-ending-7b1d' });
    expect(noLabel.status).toBe(201);
    const [unlabelled] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, noLabel.body.id));
    expect(unlabelled.label).toBe('rapidapi 7b1d');

    // Blank spaces are the same as absent: nothing was typed that a person could read.
    const blank = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'apify', label: '   ', secret: 'blank-label-key-ending-2c4e' });
    expect(blank.status).toBe(201);
    const [blankRow] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, blank.body.id));
    expect(blankRow.label).toBe('apify 2c4e');
  });

  it('keeps a typed label exactly as typed, Arabic and spaces included', async () => {
    providerAnswers(200);
    const typed = '  مفتاح إعلانات رمضان  ';
    const created = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'rapidapi', label: typed, secret: 'arabic-label-key-ending-5a3f' });
    expect(created.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, created.body.id));
    expect(row.label).toBe(typed);
  });

  it('gives two keys with the same last four characters different labels', async () => {
    providerAnswers(200);
    const first = await request(ctx.http()).post('/v1/admin/scraping-accounts').set(asAdmin()).send({ provider: 'rapidapi', secret: 'twin-key-one-ending-9e9e' });
    const second = await request(ctx.http()).post('/v1/admin/scraping-accounts').set(asAdmin()).send({ provider: 'rapidapi', secret: 'twin-key-two-ending-9e9e' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const [a] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, first.body.id));
    const [b] = await ctx.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, second.body.id));
    expect(a.label).toBe('rapidapi 9e9e');
    expect(b.label).toBe('rapidapi 9e9e (2)');
  });

  it('shows the last four characters and nothing else, and puts the account in the pool it names', async () => {
    providerAnswers(200);
    const created = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'rapidapi', label: 'tail-check', secret: 'rapid-key-ending-in-9f2c', pool: 'instagram-profile-rapidapi', poolPurpose: 'قراءة أرقام حساب إنستجرام' });
    expect(created.status).toBe(201);

    const list = await request(ctx.http()).get('/v1/admin/scraping-accounts').set(asAdmin());
    const row = list.body.accounts.find((account: { label: string }) => account.label === 'tail-check');
    // Four characters, so two keys can be told apart; the secret itself is nowhere in the response.
    expect(row.secretTail).toBe('9f2c');
    expect(JSON.stringify(list.body)).not.toContain('rapid-key-ending-in-9f2c');

    // The pool was created by the same call, bound to the account's provider, with the account in it.
    const [pool] = await ctx.db.select().from(schema.scrapingPools).where(eq(schema.scrapingPools.name, 'instagram-profile-rapidapi'));
    expect(pool).toBeDefined();
    expect(pool.provider).toBe('rapidapi');
    const members = await ctx.db.select().from(schema.scrapingPoolAccounts).where(eq(schema.scrapingPoolAccounts.poolId, pool.id));
    expect(members.map((member) => member.accountId)).toEqual([created.body.id]);
  });

  it('refuses to put an account in a pool that belongs to another provider', async () => {
    providerAnswers(200);
    await ctx.db.insert(schema.scrapingPools).values({ name: 'apify-only', provider: 'apify' });
    const res = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'rapidapi', label: 'wrong-pool', secret: 'another-key-value-here', pool: 'apify-only' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('apify');
  });

  it('moves the tail when the secret is rotated', async () => {
    providerAnswers(200);
    const created = await request(ctx.http())
      .post('/v1/admin/scraping-accounts')
      .set(asAdmin())
      .send({ provider: 'apify', label: 'rotate-me', secret: 'first-token-ending-aaaa' });
    expect(created.status).toBe(201);
    await request(ctx.http()).patch(`/v1/admin/scraping-accounts/${created.body.id}`).set(asAdmin()).send({ secret: 'second-token-ending-bbbb' }).expect(200);

    const list = await request(ctx.http()).get('/v1/admin/scraping-accounts').set(asAdmin());
    const row = list.body.accounts.find((account: { label: string }) => account.label === 'rotate-me');
    expect(row.secretTail).toBe('bbbb');
    expect(JSON.stringify(list.body)).not.toContain('second-token-ending-bbbb');
  });

  it('says the sealing key is missing rather than failing to start', async () => {
    const key = process.env.PROVIDER_CREDENTIAL_KEY;
    delete process.env.PROVIDER_CREDENTIAL_KEY;
    try {
      const res = await request(ctx.http()).post('/v1/admin/scraping-accounts').set(asAdmin()).send({ provider: 'apify', label: 'no-key', secret: 'some-token' });
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('PROVIDER_CREDENTIAL_KEY');
      const list = await request(ctx.http()).get('/v1/admin/scraping-accounts').set(asAdmin());
      expect(list.status).toBe(200);
      expect(list.body.sealingKeyPresent).toBe(false);
      // The accounts that already exist are listed and marked unreadable rather than hidden.
      const existing = list.body.accounts.find((account: { label: string }) => account.label === 'good-one');
      expect(existing?.readable).toBe(false);
    } finally {
      process.env.PROVIDER_CREDENTIAL_KEY = key;
    }
  });
});

describe('a pool that stops answering', () => {
  it('tells the admins once when it fails and once when it recovers', async () => {
    const notifier = new ScrapingPoolNotifier(ctx.db, new NotificationsService(ctx.db));
    const pools = new ScrapingPoolsService(ctx.db, new ScrapingKeyPool(ctx.db), notifier);
    const [pool] = await ctx.db.insert(schema.scrapingPools).values({ name: 'notify-pool', provider: 'apify' }).returning({ id: schema.scrapingPools.id });
    await ctx.db.insert(schema.scrapingJobs).values({ name: 'notify-job', pools: ['notify-pool'] });

    const notices = async () =>
      ctx.db
        .select()
        .from(schema.notifications)
        .where(and(eq(schema.notifications.subjectType, 'scraping_pool'), eq(schema.notifications.subjectId, pool.id)));

    // No account at all: the pool fails, and says so once however many times it is asked.
    expect((await pools.acquire('notify-job')).ok).toBe(false);
    expect((await pools.acquire('notify-job')).ok).toBe(false);
    expect(await notices()).toHaveLength(1);

    // An account appears and answers: the recovery is announced once, and a second success says nothing.
    const [account] = await ctx.db
      .insert(schema.scrapingAccounts)
      .values({ provider: 'apify', label: 'notify-account', secretSealed: sealScrapingSecret('notify-secret') })
      .returning({ id: schema.scrapingAccounts.id });
    await ctx.db.insert(schema.scrapingPoolAccounts).values({ poolId: pool.id, accountId: account.id });
    expect((await pools.acquire('notify-job')).ok).toBe(true);
    expect((await pools.acquire('notify-job')).ok).toBe(true);
    const all = await notices();
    expect(all).toHaveLength(2);
    expect(all.map((row) => row.status).sort()).toEqual(['none', 'requires_action']);
  });
});
