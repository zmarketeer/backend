import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { WhatsAppSessionService } from './whatsapp-session.service.js';
import type { WhatsAppConversationRow } from './whatsapp-messages.service.js';

/**
 * The conversations on the line that is paired now.
 *
 * The line is read from the session row, not from the request: the number paired today is a stand-in and will be
 * replaced at production, and the day it is replaced the console must show the real conversations and stop
 * showing the test ones - without anyone passing a filter they have to remember. The test line's rows are not
 * copied, deleted or relabelled; they stay rows with their own `line_number`, reachable only by asking for that
 * line by name.
 */
@Injectable()
export class WhatsAppConversationsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly sessions: WhatsAppSessionService,
  ) {}

  /** The line this console reads by default: the one that is linked right now. */
  async defaultLine(): Promise<string | null> {
    const row = await this.sessions.row();
    return row?.phoneNumber ?? null;
  }

  /**
   * One row per conversation, newest first, on one line.
   *
   * The name is the last one WhatsApp gave for the other side, taken from an inbound message: an outbound row
   * carries no name because the platform wrote it. A conversation with no inbound message yet has no name, and
   * the console draws the number.
   */
  async list(lineNumber: string, limit = 100): Promise<WhatsAppConversationRow[]> {
    const result = (await this.db.execute(sql`
      with scoped as (
        select * from ${schema.whatsappMessages} where ${schema.whatsappMessages.lineNumber} = ${lineNumber}
      ), latest as (
        select distinct on (conversation_jid)
          conversation_jid, body, sent_at, direction
        from scoped
        order by conversation_jid, sent_at desc, received_at desc
      ), named as (
        select distinct on (conversation_jid) conversation_jid, sender_name
        from scoped
        where direction = 'INBOUND' and sender_name is not null
        order by conversation_jid, sent_at desc
      ), counted as (
        select conversation_jid, count(*)::int as message_count from scoped group by conversation_jid
      )
      select l.conversation_jid as "conversationJid",
             n.sender_name as "displayName",
             l.body as "lastBody",
             l.sent_at as "lastAt",
             l.direction as "lastDirection",
             c.message_count as "messageCount"
      from latest l
      join counted c on c.conversation_jid = l.conversation_jid
      left join named n on n.conversation_jid = l.conversation_jid
      order by l.sent_at desc
      limit ${limit}
    `)) as unknown as { rows: WhatsAppConversationRow[] };
    const { rows } = result;
    return (rows as unknown as WhatsAppConversationRow[]).map((row) => ({
      ...row,
      lastAt: row.lastAt instanceof Date ? row.lastAt : new Date(row.lastAt as unknown as string),
    }));
  }

  /** The thread itself, oldest first, so a screen can render it in the order it was said. */
  async messages(lineNumber: string, conversationJid: string, limit = 200) {
    const rows = await this.db
      .select()
      .from(schema.whatsappMessages)
      .where(
        and(
          eq(schema.whatsappMessages.lineNumber, lineNumber),
          eq(schema.whatsappMessages.conversationJid, conversationJid),
        ),
      )
      .orderBy(desc(schema.whatsappMessages.sentAt))
      .limit(limit);
    return rows.reverse();
  }

  /**
   * Whether this jid has ever said anything on this line.
   *
   * The send route asks this before it accepts a message. Not because a new conversation is forbidden, but
   * because a mistyped jid and a deliberate first message look identical from the api, and only one of them is
   * worth sending from the platform's own number to a stranger.
   */
  async hasConversation(lineNumber: string, conversationJid: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: schema.whatsappMessages.id })
      .from(schema.whatsappMessages)
      .where(
        and(
          eq(schema.whatsappMessages.lineNumber, lineNumber),
          eq(schema.whatsappMessages.conversationJid, conversationJid),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }
}
