import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The conversations route: two gates, tested apart.
 *
 * The permission decides who may read other people's conversations, and the line decides which conversations
 * exist for the console. Ahmed's answer made the second one real: the number paired today is a stand-in and will
 * be replaced at production, so the default view has to follow the line that is paired now without anyone passing
 * a filter - and the test line's rows must survive untouched rather than being copied, deleted or relabelled.
 *
 * Both lines here are synthetic fixtures, not whatever happens to be in the demo data.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

/** The line that is paired now, and the stand-in it replaced. */
const LIVE = '201000000001';
const TEST_LINE = '201000000000';
const CONTACT = '201111111111@s.whatsapp.net';
const OTHER = '201222222222@s.whatsapp.net';

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const message = (lineNumber: string, id: string, conversationJid: string, body: string, sentAt: Date, direction: 'INBOUND' | 'OUTBOUND' = 'INBOUND') => ({
  lineNumber,
  conversationJid,
  providerMessageId: id,
  direction,
  // Fixtures stand for what came off the line, which is what the socket writes.
  source: 'LINE' as const,
  deliveryStatus: 'RECEIVED' as const,
  senderJid: direction === 'INBOUND' ? conversationJid : null,
  senderName: direction === 'INBOUND' ? 'منى' : null,
  body,
  mediaKind: null,
  mediaMime: null,
  mediaName: null,
  mediaCaption: null,
  sentAt,
});

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.db.delete(schema.whatsappMessages);
  await ctx.db.delete(schema.whatsappSession);
  // The migration backfills every platform admin with conversations.read; the refusal test takes it away, so each
  // test starts from the granted state and removes it where that is the point.
  await ctx.db.execute(sql`update users set permissions = array['conversations.read'] where role = 'PLATFORM_ADMIN'`);
  // The line paired now is the live one; the stand-in's rows exist beside it.
  await ctx.db.insert(schema.whatsappSession).values({ phoneNumber: LIVE, linkedAt: new Date(), heartbeatAt: new Date() });
  const base = Date.now() - 60_000;
  await ctx.db.insert(schema.whatsappMessages).values([
    message(LIVE, 'live-1', CONTACT, 'رسالة على الخط الحقيقي', new Date(base)),
    message(LIVE, 'live-2', CONTACT, 'ورد', new Date(base + 1_000), 'OUTBOUND'),
    message(LIVE, 'live-3', OTHER, 'محادثة تانية', new Date(base + 2_000)),
    message(TEST_LINE, 'test-1', CONTACT, 'رسالة على خط الاختبار', new Date(base + 3_000)),
  ]);
});

describe('the permission', () => {
  it('refuses the route without conversations.read, and says which permission it wanted', async () => {
    await ctx.db.execute(sql`update users set permissions = '{}' where role = 'PLATFORM_ADMIN'`);
    const res = await request(ctx.http()).get('/v1/admin/whatsapp/conversations').set(admin());
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_REQUIRED');
    expect(res.body.permission).toBe('conversations.read');
  });

  it('serves the route to an admin who holds it', async () => {
    const res = await request(ctx.http()).get('/v1/admin/whatsapp/conversations').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.line).toBe(LIVE);
  });
});

describe('the line', () => {
  it('lists the conversations on the paired line only, and counts only that line', async () => {
    const res = await request(ctx.http()).get('/v1/admin/whatsapp/conversations').set(admin());
    expect(res.status).toBe(200);
    const jids = res.body.items.map((item: { conversationJid: string }) => item.conversationJid).sort();
    expect(jids).toEqual([CONTACT, OTHER].sort());
    // The contact's thread has two messages on the live line; the third one is on the stand-in and must not be
    // counted into it.
    const contact = res.body.items.find((item: { conversationJid: string }) => item.conversationJid === CONTACT);
    expect(contact.messageCount).toBe(2);
    expect(contact.displayName).toBe('منى');
  });

  it('keeps the stand-in line’s rows exactly as they were', async () => {
    await request(ctx.http()).get('/v1/admin/whatsapp/conversations').set(admin());
    const rows = await ctx.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.lineNumber, TEST_LINE));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ providerMessageId: 'test-1', body: 'رسالة على خط الاختبار', lineNumber: TEST_LINE });
  });

  it('scopes the thread to the paired line too, so a jid shared by both lines cannot leak the other one', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/whatsapp/conversations/${encodeURIComponent(CONTACT)}/messages`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.line).toBe(LIVE);
    expect(res.body.items.map((item: { providerMessageId: string }) => item.providerMessageId)).toEqual(['live-1', 'live-2']);
  });

  it('answers with no line and no conversations when nothing is paired', async () => {
    await ctx.db.delete(schema.whatsappSession);
    const res = await request(ctx.http()).get('/v1/admin/whatsapp/conversations').set(admin());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ line: null, items: [] });
  });
});
