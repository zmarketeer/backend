import { and, eq, inArray } from 'drizzle-orm';
import { schema } from '../../../db/db.js';
import type { Executor, NotificationRow } from '../notifications.service.js';
import { adminRecipients, initials } from './helpers.js';

/**
 * Who runs the brand, for a message: the people who can answer in its threads. Narrower than
 * `brandRecipients` on purpose, because branch staff check visits in and do not chat with influencers.
 */
async function chatBrandRecipients(exec: Executor, brandId: string) {
  const rows = await exec
    .select({ userId: schema.brandMembers.userId })
    .from(schema.brandMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
    .where(
      and(
        eq(schema.brandMembers.brandId, brandId),
        eq(schema.users.isActive, true),
        inArray(schema.brandMembers.role, ['ORG_OWNER', 'BRAND_MANAGER']),
      ),
    );
  return [...new Set(rows.map((r) => r.userId))];
}

/**
 * A message that just landed, for everyone who can read the thread except the person who wrote it.
 */
export async function chatMessageRows(
  exec: Executor,
  conversationId: string,
  messageId: string,
): Promise<NotificationRow[]> {
  const [conversation] = await exec
    .select({
      kind: schema.conversations.kind,
      influencerId: schema.conversations.influencerId,
      brandId: schema.conversations.brandId,
    })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, conversationId));
  if (!conversation) return [];
  const [message] = await exec
    .select({
      senderUserId: schema.messages.senderUserId,
      senderSide: schema.messages.senderSide,
      senderName: schema.messages.senderName,
      visibility: schema.messages.visibility,
    })
    .from(schema.messages)
    .where(eq(schema.messages.id, messageId));
  if (!message || message.visibility !== 'PUBLIC') return [];

  const influencer = conversation.influencerId
    ? (
        await exec
          .select({ userId: schema.influencers.userId, name: schema.influencers.displayName })
          .from(schema.influencers)
          .where(eq(schema.influencers.id, conversation.influencerId))
      )[0]
    : undefined;
  const brand = conversation.brandId
    ? (
        await exec
          .select({ name: schema.brands.name })
          .from(schema.brands)
          .where(eq(schema.brands.id, conversation.brandId))
      )[0]
    : undefined;

  const subjectNames = { influencer: influencer?.name ?? '', brand: brand?.name ?? '' };
  const actorKind = message.senderSide === 'PLATFORM' ? 'staff' : message.senderSide === 'BRAND' ? 'brand' : 'influencer';
  const row = (userId: string, actionTarget: string): NotificationRow => ({
    userId,
    category: 'messages',
    eventCode: 'chat.message',
    title: 'رسالة جديدة',
    body: 'وصلتك رسالة جديدة من {sender}.',
    bodyParams: { sender: message.senderName },
    subjectType: 'conversation',
    subjectId: conversationId,
    subjectNames,
    actorKind,
    actorId: null,
    actorName: message.senderName,
    actorInitials: initials(message.senderName),
    status: 'none',
    statusLabel: null,
    actionLabel: 'فتح المحادثة',
    actionKind: 'primary',
    actionTarget,
    icon: 'message',
  });

  const rows: NotificationRow[] = [];
  const seen = new Set<string>();
  const add = (userId: string, actionTarget: string) => {
    if (userId === message.senderUserId || seen.has(userId)) return;
    seen.add(userId);
    rows.push(row(userId, actionTarget));
  };

  if (conversation.kind !== 'BRAND_INFLUENCER' && message.senderSide !== 'PLATFORM') {
    for (const userId of await adminRecipients(exec)) add(userId, '/chats');
  }
  if (message.senderSide !== 'BRAND' && conversation.brandId) {
    for (const userId of await chatBrandRecipients(exec, conversation.brandId)) add(userId, '/messages');
  }
  if (message.senderSide !== 'INFLUENCER' && influencer?.userId) add(influencer.userId, '/messages');
  return rows;
}
