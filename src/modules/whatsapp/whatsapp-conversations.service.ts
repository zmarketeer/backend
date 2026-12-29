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
  async list(lineNumber: string, limit = 100, campaignId?: string): Promise<WhatsAppConversationRow[]> {
    // A campaign's conversations are the ones whose other side is a person invited to it. There is no conversation
    // row to carry a campaign: a thread exists because a phone wrote, so the link is the phone, and the numbers are
    // compared as digits because WhatsApp stores a jid without the plus a profile's number is typed with.
    // The number a person gave at signup is `users.mobile`, reached through her profile: a profile has no phone of
    // its own, and a thread is a phone. A person with no mobile cannot be matched, which is why the scope is a
    // subset rather than a promise that every thread on the line belongs to somebody.
    const invited = campaignId
      ? sql`and conversation_jid in (
          select distinct regexp_replace(u.mobile, '[^0-9]', '', 'g')
          from ${schema.invitations} inv
          join ${schema.influencers} i on i.id = inv.influencer_id
          join ${schema.users} u on u.id = i.user_id
          where inv.campaign_id = ${campaignId} and u.mobile is not null
        )`
      : sql``;
    const result = (await this.db.execute(sql`
      with scoped as (
        select * from ${schema.whatsappMessages}
        where ${schema.whatsappMessages.lineNumber} = ${lineNumber} ${invited}
      ), latest as (
        -- A message the sender took back is not a preview of what the thread says: the list shows an empty line
        -- and the thread itself carries the marker. Showing the words would put withdrawn text on a screen that
        -- is meant to be a summary.
        select distinct on (conversation_jid)
          conversation_jid,
          case when revoked_at is not null then '' else body end as body,
          sent_at, direction
        from scoped
        order by conversation_jid, sent_at desc, received_at desc
      ), named as (
        select distinct on (conversation_jid) conversation_jid, sender_name
        from scoped
        where direction = 'INBOUND' and sender_name is not null
        order by conversation_jid, sent_at desc
      ), counted as (
        select conversation_jid, count(*)::int as message_count from scoped group by conversation_jid
      ), last_out as (
        -- The last thing the platform said. Everything inbound after it is a thread waiting on a person.
        select conversation_jid, max(sent_at) as at
        from scoped where direction = 'OUTBOUND' group by conversation_jid
      ), waiting as (
        select s.conversation_jid, count(*)::int as awaiting
        from scoped s
        left join last_out o on o.conversation_jid = s.conversation_jid
        where s.direction = 'INBOUND' and (o.at is null or s.sent_at > o.at)
        group by s.conversation_jid
      )
      select l.conversation_jid as "conversationJid",
             n.sender_name as "displayName",
             l.body as "lastBody",
             l.sent_at as "lastAt",
             l.direction as "lastDirection",
             c.message_count as "messageCount",
             coalesce(w.awaiting, 0) as "awaitingReply"
      from latest l
      join counted c on c.conversation_jid = l.conversation_jid
      left join named n on n.conversation_jid = l.conversation_jid
      left join waiting w on w.conversation_jid = l.conversation_jid
      order by l.sent_at desc
      limit ${limit}
    `)) as unknown as { rows: WhatsAppConversationRow[] };
    const { rows } = result;
    return (rows as unknown as WhatsAppConversationRow[]).map((row) => ({
      ...row,
      lastAt: row.lastAt instanceof Date ? row.lastAt : new Date(row.lastAt as unknown as string),
    }));
  }

  /**
   * The thread itself, oldest first, so a screen can render it in the order it was said.
   *
   * A message the sender took back is still in the thread and still in the answer - the console can say it was
   * revoked and when - but its words are not served: `body` comes back empty and the caption null, with
   * `revokedAt` set. An empty body with no `revokedAt` is a message that really was empty; the two must not look
   * alike, which is why the marker travels with the row rather than the row being dropped.
   */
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
    return rows.reverse().map((row) => (row.revokedAt ? { ...row, body: '', mediaCaption: null } : row));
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
