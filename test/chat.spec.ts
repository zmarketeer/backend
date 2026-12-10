import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq, ne } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { signConnectionToken } from '../src/modules/chat/chat.realtime.js';
import { createTestApp, seededContext, tokenFor, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let adminToken: string;
let influencerToken: string;
let ownerToken: string;
let glowOwnerToken: string;
let brandId: string;
let glowBrandId: string;
let influencerProfileId: string;
let influencerUserId: string;
let otherInfluencerToken: string;

const asInfluencer = () => ({ Authorization: `Bearer ${influencerToken}` });
const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });
const asBrand = (brand: string, token = ownerToken) => ({ Authorization: `Bearer ${token}`, 'X-Brand-Id': brand });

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

  const [mine] = await ctx.db
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, influencerProfileId));
  influencerUserId = mine.userId!;

  // A second influencer, so "her thread" can be asked for by somebody it is not hers to read.
  const [other] = await ctx.db
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(and(ne(schema.influencers.id, influencerProfileId), ne(schema.influencers.userId, influencerUserId)));
  otherInfluencerToken = await tokenFor(ctx, other.userId!, 'INFLUENCER');
}, 60000);

afterAll(async () => {
  await ctx.close();
});

describe('the influencer thread with the platform', () => {
  it('opens once, and the first message is unread for the platform and read for her', async () => {
    const opened = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    expect(opened.status).toBe(201);
    expect(opened.body.kind).toBe('ADMIN_INFLUENCER');
    expect(opened.body.participants.influencer.name).toBeTruthy();
    expect(opened.body.participants.brand).toBeNull();

    // Opening it again is the same thread, not a second inbox.
    const again = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    expect(again.body.id).toBe(opened.body.id);

    const sent = await request(ctx.http())
      .post(`/v1/influencer/conversations/${opened.body.id}/messages`)
      .set(asInfluencer())
      .send({ body: 'محتاجة أعدل التغطية، الصورة اتشالت من الحساب.', clientNonce: 'n-1' });
    expect(sent.status).toBe(201);
    expect(sent.body.senderSide).toBe('INFLUENCER');
    expect(sent.body.mine).toBe(true);

    const mine = await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer());
    expect(mine.body.total).toBe(1);
    // Her own message is never unread to her.
    expect(mine.body.items[0].unreadCount).toBe(0);
    expect(mine.body.items[0].lastMessage.body).toContain('أعدل التغطية');

    // The preview is the newest message in the thread, not the message whose created_at equals the
    // stored last_message_at. That equality was between a microsecond column and a millisecond value
    // written back from JavaScript, so it missed and every row read as empty; move the sort key off
    // the message by a millisecond and the sentence still has to be there.
    const [thread] = await ctx.db.select().from(schema.conversations).where(eq(schema.conversations.id, opened.body.id));
    await ctx.db
      .update(schema.conversations)
      .set({ lastMessageAt: new Date(thread.lastMessageAt!.getTime() + 1) })
      .where(eq(schema.conversations.id, opened.body.id));
    const mismatched = await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer());
    expect(mismatched.body.items[0].lastMessage.body).toContain('أعدل التغطية');
    expect(mismatched.body.items[0].lastMessage.hasAttachment).toBe(false);
    await ctx.db
      .update(schema.conversations)
      .set({ lastMessageAt: thread.lastMessageAt })
      .where(eq(schema.conversations.id, opened.body.id));

    const platform = await request(ctx.http()).get('/v1/admin/conversations').set(asAdmin());
    const row = platform.body.items.find((item: any) => item.id === opened.body.id);
    expect(row.unreadCount).toBe(1);

    const reply = await request(ctx.http())
      .post(`/v1/admin/conversations/${opened.body.id}/messages`)
      .set(asAdmin())
      .send({ body: 'تمام، ابعتيلي الرابط الجديد.' });
    expect(reply.status).toBe(201);
    expect(reply.body.senderSide).toBe('PLATFORM');
    expect(reply.body.mine).toBe(true);

    const afterReply = await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer());
    expect(afterReply.body.items[0].unreadCount).toBe(1);

    const read = await request(ctx.http()).post(`/v1/influencer/conversations/${opened.body.id}/read`).set(asInfluencer()).send({});
    expect(read.status).toBe(201);
    const afterRead = await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer());
    expect(afterRead.body.items[0].unreadCount).toBe(0);
  });

  it('answers a retried send with the message the first attempt wrote', async () => {
    const opened = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    const send = () =>
      request(ctx.http())
        .post(`/v1/influencer/conversations/${opened.body.id}/messages`)
        .set(asInfluencer())
        .send({ body: 'رسالة واحدة', clientNonce: 'retry-1' });

    const first = await send();
    const second = await send();
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);

    const page = await request(ctx.http()).get(`/v1/influencer/conversations/${opened.body.id}/messages`).set(asInfluencer());
    const bodies = page.body.items.filter((item: any) => item.body === 'رسالة واحدة');
    expect(bodies).toHaveLength(1);
  });

  it('pages backwards from the newest message', async () => {
    const opened = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    for (const body of ['واحد', 'اتنين', 'تلاتة']) {
      await request(ctx.http()).post(`/v1/influencer/conversations/${opened.body.id}/messages`).set(asInfluencer()).send({ body });
    }
    const first = await request(ctx.http())
      .get(`/v1/influencer/conversations/${opened.body.id}/messages?limit=2`)
      .set(asInfluencer());
    expect(first.body.hasMore).toBe(true);
    expect(first.body.items).toHaveLength(2);
    // The page is the newest two, oldest last, so a surface can append under what it already shows.
    expect(first.body.items[1].body).toBe('تلاتة');

    const older = await request(ctx.http())
      .get(`/v1/influencer/conversations/${opened.body.id}/messages?limit=2&before=${first.body.items[0].createdAt}`)
      .set(asInfluencer());
    expect(older.body.items.every((item: any) => item.body !== 'تلاتة')).toBe(true);
  });

  it('is not hers to read for another influencer, and not a brand’s either', async () => {
    const opened = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    const stranger = await request(ctx.http())
      .get(`/v1/influencer/conversations/${opened.body.id}/messages`)
      .set({ Authorization: `Bearer ${otherInfluencerToken}` });
    expect(stranger.status).toBe(404);

    const brand = await request(ctx.http())
      .get(`/v1/brand/conversations/${opened.body.id}/messages`)
      .set(asBrand(brandId));
    expect(brand.status).toBe(404);
  });
});

describe('a brand thread with an influencer', () => {
  it('is created from the brand side, and the platform can read it but not speak in it', async () => {
    const opened = await request(ctx.http())
      .post(`/v1/brand/conversations/with/${influencerProfileId}`)
      .set(asBrand(brandId))
      .send({});
    expect(opened.status).toBe(201);
    expect(opened.body.kind).toBe('BRAND_INFLUENCER');
    expect(opened.body.participants.brand.name).toBeTruthy();

    const sent = await request(ctx.http())
      .post(`/v1/brand/conversations/${opened.body.id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'عايزين نأجل التغطية لبكرة.' });
    expect(sent.status).toBe(201);
    expect(sent.body.senderSide).toBe('BRAND');

    // Her side of the same thread, with the brand named.
    const hers = await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer());
    const row = hers.body.items.find((item: any) => item.id === opened.body.id);
    expect(row.participants.brand.id).toBe(brandId);
    expect(row.unreadCount).toBe(1);

    // The platform reads it, and does not become a third voice in it.
    const read = await request(ctx.http()).get(`/v1/admin/conversations/${opened.body.id}/messages`).set(asAdmin());
    expect(read.status).toBe(200);
    expect(read.body.items).toHaveLength(1);
    const speak = await request(ctx.http())
      .post(`/v1/admin/conversations/${opened.body.id}/messages`)
      .set(asAdmin())
      .send({ body: 'أنا هنا.' });
    expect(speak.status).toBe(403);

    // And another brand has no way in.
    const other = await request(ctx.http())
      .get(`/v1/brand/conversations/${opened.body.id}/messages`)
      .set(asBrand(glowBrandId, glowOwnerToken));
    expect(other.status).toBe(404);
  });

  it('does not list another brand’s threads', async () => {
    const glow = await request(ctx.http()).get('/v1/brand/conversations').set(asBrand(glowBrandId, glowOwnerToken));
    expect(glow.status).toBe(200);
    expect(glow.body.items.every((item: any) => item.participants.brand?.id === glowBrandId)).toBe(true);
  });

  it('refuses a reference to something the thread’s subjects cannot see', async () => {
    const opened = await request(ctx.http())
      .post(`/v1/brand/conversations/with/${influencerProfileId}`)
      .set(asBrand(brandId))
      .send({});
    const [otherCampaign] = await ctx.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(ne(schema.campaigns.brandId, brandId));
    const res = await request(ctx.http())
      .post(`/v1/brand/conversations/${opened.body.id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'شوفوا الحملة دي', ref: { kind: 'CAMPAIGN', id: otherCampaign.id } });
    expect(res.status).toBe(400);
  });
});

describe('the brand thread with the platform', () => {
  it('opens once from the brand side, and the platform answers in it', async () => {
    // The path is 'with/platform', a literal, and it has to be matched before 'with/:influencerId':
    // this assertion is what keeps the router from reading "platform" as an influencer id.
    const opened = await request(ctx.http()).post('/v1/brand/conversations/with/platform').set(asBrand(brandId)).send({});
    expect(opened.status).toBe(201);
    expect(opened.body.kind).toBe('ADMIN_BRAND');
    expect(opened.body.participants.brand.id).toBe(brandId);
    expect(opened.body.participants.influencer).toBeNull();

    // Pressing it again lands in the same thread, not a second inbox.
    const again = await request(ctx.http()).post('/v1/brand/conversations/with/platform').set(asBrand(brandId)).send({});
    expect(again.body.id).toBe(opened.body.id);

    const sent = await request(ctx.http())
      .post(`/v1/brand/conversations/${opened.body.id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'محتاجين نعدل ميزانية الحملة.' });
    expect(sent.status).toBe(201);
    expect(sent.body.senderSide).toBe('BRAND');

    const platform = await request(ctx.http()).get('/v1/admin/conversations').set(asAdmin());
    const row = platform.body.items.find((item: any) => item.id === opened.body.id);
    expect(row).toBeTruthy();
    expect(row.unreadCount).toBe(1);

    const reply = await request(ctx.http())
      .post(`/v1/admin/conversations/${opened.body.id}/messages`)
      .set(asAdmin())
      .send({ body: 'تحت أمرك، عدلت الميزانية.' });
    expect(reply.status).toBe(201);

    // One thread per brand: another brand opens its own, and cannot read this one.
    const other = await request(ctx.http())
      .post('/v1/brand/conversations/with/platform')
      .set(asBrand(glowBrandId, glowOwnerToken))
      .send({});
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(opened.body.id);

    const peek = await request(ctx.http())
      .get(`/v1/brand/conversations/${opened.body.id}/messages`)
      .set(asBrand(glowBrandId, glowOwnerToken));
    expect(peek.status).toBe(404);
  });
});

describe('what a message sets off', () => {
  it('writes one journal row for the other side, and none for the writer', async () => {
    const opened = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    // The support thread is the same row across this file, so the assertion is about what this send
    // wrote, not about every row the thread has ever produced.
    const seen = async () =>
      ctx.db
        .select({ id: schema.notifications.id, userId: schema.notifications.userId })
        .from(schema.notifications)
        .where(and(eq(schema.notifications.category, 'messages'), eq(schema.notifications.subjectId, opened.body.id)));
    const before = new Set((await seen()).map((row) => row.id));

    await request(ctx.http())
      .post(`/v1/influencer/conversations/${opened.body.id}/messages`)
      .set(asInfluencer())
      .send({ body: 'رسالة لازم توصل.' });

    const rows = (await seen()).filter((row) => !before.has(row.id));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.userId !== influencerUserId)).toBe(true);

    const admins = await ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.role, 'PLATFORM_ADMIN'));
    for (const row of rows) expect(admins.some((admin) => admin.id === row.userId)).toBe(true);
  });

  it('mints a token that names only the channels the reader may open', async () => {
    const res = await request(ctx.http()).get('/v1/realtime/token').set(asInfluencer());
    expect(res.status).toBe(200);
    // No token secret in the test environment: the surfaces fall back to HTTP, and the answer says so.
    expect(res.body.token).toBeNull();
    expect(res.body.enabled).toBe(false);
    expect(res.body.channels[0]).toBe(`chat:user:${influencerUserId}`);
    expect(res.body.channels.length).toBeGreaterThan(1);
  });
});

describe('the connection token', () => {
  it('is an HS256 JWT over the secret, carrying the channels and an expiry', () => {
    const token = signConnectionToken('s3cret', { sub: 'user-1', channels: ['chat:user:user-1'], ttlSeconds: 600, now: 1000 });
    const [header, payload, signature] = token.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
      sub: 'user-1',
      channels: ['chat:user:user-1'],
      iat: 1000,
      exp: 1600,
    });
    expect(signature).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('the unread filter', () => {
  it('splits the list into threads with something new and threads with nothing new', async () => {
    // Two threads, one of each state, set up rather than inherited: the support thread is marked read
    // here, and the brand thread carries a message she has not opened.
    const support = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    await request(ctx.http()).post(`/v1/influencer/conversations/${support.body.id}/read`).set(asInfluencer()).send({});
    const brand = await request(ctx.http()).post(`/v1/brand/conversations/with/${influencerProfileId}`).set(asBrand(brandId)).send({});
    await request(ctx.http())
      .post(`/v1/brand/conversations/${brand.body.id}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'لسه محتاجين ردك.' });

    const all = await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer());
    const unread = await request(ctx.http()).get('/v1/influencer/conversations?unread=true').set(asInfluencer());
    const read = await request(ctx.http()).get('/v1/influencer/conversations?unread=false').set(asInfluencer());

    const ids = (res: any) => res.body.items.map((item: any) => item.id);
    expect(ids(unread)).toContain(brand.body.id);
    expect(ids(unread)).not.toContain(support.body.id);
    expect(ids(read)).toContain(support.body.id);
    expect(ids(read)).not.toContain(brand.body.id);

    // The filter agrees with the badge on every row it returns, and the two halves add up to the whole.
    expect(unread.body.items.every((item: any) => item.unreadCount > 0)).toBe(true);
    expect(read.body.items.every((item: any) => item.unreadCount === 0)).toBe(true);
    expect(unread.body.total).toBeLessThan(all.body.total);
    expect(unread.body.total + read.body.total).toBe(all.body.total);
  });
});

describe('the schema', () => {
  it('refuses a thread that does not name the subjects its kind joins', async () => {
    await expect(
      ctx.db.insert(schema.conversations).values({ kind: 'BRAND_INFLUENCER', influencerId: influencerProfileId }),
    ).rejects.toThrow();
    await expect(
      ctx.db.insert(schema.conversations).values({ kind: 'ADMIN_INFLUENCER', brandId }),
    ).rejects.toThrow();
  });

  it('refuses a message that names a reference kind without an id', async () => {
    const opened = await request(ctx.http()).post('/v1/influencer/conversations/support').set(asInfluencer()).send({});
    await expect(
      ctx.db.insert(schema.messages).values({
        conversationId: opened.body.id,
        senderUserId: influencerUserId,
        senderSide: 'INFLUENCER',
        senderName: 'سلمى',
        body: 'بلا مرجع',
        refKind: 'COVERAGE',
      }),
    ).rejects.toThrow();
  });
});

/**
 * The platform's own note about a thread. The dispute surface needs it: the platform moderates a
 * brand-to-influencer thread and has to be able to write down what it decided about it, and neither
 * side may learn that a note exists. So the tests read the same thread three ways, and the two party
 * reads are the ones that matter.
 */
describe('an internal note', () => {
  const noteBody = 'ملاحظة داخلية: التأجيل مقبول، لا تصعيد.';

  const openThread = async () => {
    const opened = await request(ctx.http())
      .post(`/v1/brand/conversations/with/${influencerProfileId}`)
      .set(asBrand(brandId))
      .send({});
    const threadId = opened.body.id as string;
    await request(ctx.http())
      .post(`/v1/brand/conversations/${threadId}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'الموعد اتأجل لبكرة.' });
    return threadId;
  };

  it('is read only by the console, and moves nothing either side can see', async () => {
    const threadId = await openThread();
    const hersBefore = (await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer())).body.items.find(
      (row: any) => row.id === threadId,
    );
    // The pair's thread is one thread for every test in this file, so what is asserted here is what
    // the note changes, not an absolute count.
    expect(hersBefore.unreadCount).toBeGreaterThan(0);
    const brandPageBefore = await request(ctx.http()).get(`/v1/brand/conversations/${threadId}/messages`).set(asBrand(brandId));
    const herPageBefore = await request(ctx.http()).get(`/v1/influencer/conversations/${threadId}/messages`).set(asInfluencer());

    const note = await request(ctx.http())
      .post(`/v1/admin/conversations/${threadId}/messages`)
      .set(asAdmin())
      .send({ body: noteBody, visibility: 'INTERNAL' });
    expect(note.status).toBe(201);
    expect(note.body.visibility).toBe('INTERNAL');

    // Neither party reads it, in the thread itself.
    for (const [door, headers, before] of [
      ['brand', asBrand(brandId), brandPageBefore],
      ['influencer', asInfluencer(), herPageBefore],
    ] as const) {
      const page = await request(ctx.http()).get(`/v1/${door}/conversations/${threadId}/messages`).set(headers as never);
      expect(page.status).toBe(200);
      expect(page.body.items.map((item: any) => item.body)).not.toContain(noteBody);
      // The note added nothing to what they can read: the same messages, in the same number.
      expect(page.body.items).toHaveLength(before.body.items.length);
    }

    // The console reads the thread with its own note in it, marked as such.
    const admin = await request(ctx.http()).get(`/v1/admin/conversations/${threadId}/messages`).set(asAdmin());
    expect(admin.body.items).toHaveLength(brandPageBefore.body.items.length + 1);
    const newest = admin.body.items[admin.body.items.length - 1];
    expect(newest.body).toBe(noteBody);
    expect(newest.visibility).toBe('INTERNAL');

    // And it moved nothing they can see: not the preview, not the unread badge, not the instant the
    // list is ordered by.
    const hersAfter = (await request(ctx.http()).get('/v1/influencer/conversations').set(asInfluencer())).body.items.find(
      (row: any) => row.id === threadId,
    );
    expect(hersAfter.unreadCount).toBe(hersBefore.unreadCount);
    expect(hersAfter.lastMessage.body).toBe(hersBefore.lastMessage.body);
    expect(new Date(hersAfter.lastMessageAt).getTime()).toBe(new Date(hersBefore.lastMessageAt).getTime());

    // Nothing was journaled for anyone about it.
    const journal = await ctx.db.select().from(schema.notifications).where(eq(schema.notifications.subjectId, note.body.id));
    expect(journal).toHaveLength(0);
  });

  it('is refused to a party, and cannot carry a reference', async () => {
    const threadId = await openThread();

    const byBrand = await request(ctx.http())
      .post(`/v1/brand/conversations/${threadId}/messages`)
      .set(asBrand(brandId))
      .send({ body: 'ملاحظة', visibility: 'INTERNAL' });
    expect(byBrand.status).toBe(403);

    const byInfluencer = await request(ctx.http())
      .post(`/v1/influencer/conversations/${threadId}/messages`)
      .set(asInfluencer())
      .send({ body: 'ملاحظة', visibility: 'INTERNAL' });
    expect(byInfluencer.status).toBe(403);

    // A thread's campaign is read off its newest message, so a note that carried a reference would
    // change what both sides see the thread is about. The write path refuses it.
    const [campaign] = await ctx.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.brandId, brandId));
    const withRef = await request(ctx.http())
      .post(`/v1/admin/conversations/${threadId}/messages`)
      .set(asAdmin())
      .send({ body: noteBody, visibility: 'INTERNAL', ref: { kind: 'CAMPAIGN', id: campaign.id } });
    expect(withRef.status).toBe(400);

    // And the platform still cannot say anything public in this thread.
    const publicOne = await request(ctx.http())
      .post(`/v1/admin/conversations/${threadId}/messages`)
      .set(asAdmin())
      .send({ body: 'أنا هنا.' });
    expect(publicOne.status).toBe(403);
  });
});
