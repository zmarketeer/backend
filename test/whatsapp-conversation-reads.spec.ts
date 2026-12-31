import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { WhatsAppConversationsService } from '../src/modules/whatsapp/whatsapp-conversations.service.js';
import request from 'supertest';

/**
 * What the console's WhatsApp screen can be told honestly.
 *
 * The frame draws an unread badge, and the thread payload only carries `messageCount`, which is the total - a badge
 * drawn from it says 40 on a thread with nothing new. There is no read marker in the schema, and inventing one here
 * would be a decision about who reads what. What the messages do answer is how many arrived after the platform's
 * last message: a thread waiting on a person. That is the number this read returns, under a name that says what it
 * is rather than borrowing the word the frame uses.
 *
 * The second half is the campaign scope. A thread has no campaign row - it exists because a phone wrote - so a
 * campaign's conversations are the ones whose other side is a person invited to that campaign, matched on digits
 * because WhatsApp stores a jid without the plus a number is typed with.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let conversations: WhatsAppConversationsService;

const LINE = '201000000001';

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  conversations = ctx.app.get(WhatsAppConversationsService);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

let seq = 0;
const message = (jid: string, direction: 'INBOUND' | 'OUTBOUND', minutesAgo: number, body = 'نص') => ({
  lineNumber: LINE,
  conversationJid: jid,
  providerMessageId: `prov-${++seq}`,
  direction,
  // These fixtures stand for what came off the line; a platform send is recorded by the outbox path.
  source: 'LINE' as const,
  deliveryStatus: 'RECEIVED' as const,
  senderJid: direction === 'INBOUND' ? jid : LINE,
  senderName: direction === 'INBOUND' ? 'سلمى' : null,
  body,
  sentAt: new Date(Date.now() - minutesAgo * 60_000),
  receivedAt: new Date(),
});

describe('a conversation says how much of it is waiting on a person', () => {
  it('counts the inbound messages that came after the platform’s last message', async () => {
    // Three messages: she wrote, the platform answered, she wrote again. One is waiting.
    await ctx.db.insert(schema.whatsappMessages).values([
      message('201111111111', 'INBOUND', 30),
      message('201111111111', 'OUTBOUND', 20),
      message('201111111111', 'INBOUND', 10),
    ]);
    const [row] = await conversations.list(LINE);
    expect(row).toMatchObject({ conversationJid: '201111111111', messageCount: 3, awaitingReply: 1 });
  });

  it('counts every message of a thread the platform never answered', async () => {
    await ctx.db.insert(schema.whatsappMessages).values([message('201222222222', 'INBOUND', 40), message('201222222222', 'INBOUND', 35)]);
    const rows = await conversations.list(LINE);
    const row = rows.find((entry) => entry.conversationJid === '201222222222');
    expect(row).toMatchObject({ awaitingReply: 2, messageCount: 2 });
  });

  it('answers zero for a thread whose last word was the platform’s', async () => {
    await ctx.db.insert(schema.whatsappMessages).values([message('201333333333', 'INBOUND', 50), message('201333333333', 'OUTBOUND', 45)]);
    const rows = await conversations.list(LINE);
    expect(rows.find((entry) => entry.conversationJid === '201333333333')).toMatchObject({ awaitingReply: 0 });
  });
});

describe('a campaign’s conversations', () => {
  it('are the threads of the people invited to it, and nobody else', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: `wa-${Math.random().toString(36).slice(2, 8)}`, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50_000, landingUrl: 'https://example.com/wa', branchIds: [seed.branchIds[0]] });
    expect(created.status, String(created.text).slice(0, 300)).toBe(201);
    const campaignId = created.body.id as string;
    const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/status`).set(headers(seed.ownerToken, seed.brandId)).send({ status: 'COLLECTING_RESPONSES' });
    expect(moved.status, String(moved.text).slice(0, 300)).toBe(201);

    // Her signup number, which is what a jid can be matched against: WhatsApp stores digits, no plus.
    const [profile] = await ctx.db.select({ userId: schema.influencers.userId }).from(schema.influencers).where(eq(schema.influencers.id, seed.influencerProfileId));
    expect(profile?.userId, 'the seeded influencer has no user account to carry a number').toBeTruthy();
    await ctx.db.update(schema.users).set({ mobile: '+201444444444' }).where(eq(schema.users.id, profile!.userId!));
    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/invitations`)
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(invited.status, String(invited.text).slice(0, 300)).toBe(201);

    await ctx.db.insert(schema.whatsappMessages).values([message('201444444444', 'INBOUND', 5), message('201999999999', 'INBOUND', 5)]);

    const scoped = await conversations.list(LINE, 100, campaignId);
    expect(scoped.map((row) => row.conversationJid)).toContain('201444444444');
    expect(scoped.map((row) => row.conversationJid)).not.toContain('201999999999');
    // And the whole line still shows both, so the scope is a filter on the read and not a second source of truth.
    const everything = await conversations.list(LINE);
    expect(everything.map((row) => row.conversationJid)).toContain('201999999999');
  });
});
