import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { WhatsAppMessagesService } from '../src/modules/whatsapp/whatsapp-messages.service.js';

/**
 * A permission with no holder is a feature that is dead on arrival.
 *
 * conversations.write shipped with the send route and nobody held it: the console would draw the reply box,
 * the api would answer 403, and the first person to find out would be the one who built the screen. This
 * file holds the two halves of the fix - the migration that grants it to the readers, and the route that
 * refuses a caller who has read without write.
 */
let ctx: TestCtx;
let adminToken: string;
let sessions: WhatsAppSessionService;
let messages: WhatsAppMessagesService;

const LINE = '201000000000';
const JID = '201111111111@s.whatsapp.net';

/** The send in this file goes to this number, so the gate has to know it before the app is built. */
process.env.WHATSAPP_ALLOWLIST = '201111111111';

beforeAll(async () => {
  ctx = await createTestApp();
  const seeded = await seededContext(ctx);
  adminToken = seeded.adminToken;
  sessions = new WhatsAppSessionService(ctx.db);
  messages = new WhatsAppMessagesService(ctx.db);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

const grantSql = readFileSync(join(process.cwd(), 'drizzle/0101_whatsapp_conversations_write_grant.sql'), 'utf8');

const permissionsOf = async (email: string): Promise<string[]> => {
  const { rows } = (await ctx.db.execute(sql`
    select permissions from users where email = ${email} limit 1
  `)) as unknown as { rows: { permissions: string[] | null }[] };
  return rows[0]?.permissions ?? [];
};

describe('the conversations.write grant', () => {
  it('gives write to a reader, and to nobody who was not already reading', async () => {
    await ctx.db.execute(sql`update users set permissions = array['conversations.read'] where role = 'PLATFORM_ADMIN'`);
    // A real account that holds nothing: the grant must leave it alone.
    const bystander = (await ctx.db.execute(sql`
      select email from users where role <> 'PLATFORM_ADMIN' order by email limit 1
    `)) as unknown as { rows: { email: string }[] };
    const bystanderEmail = bystander.rows[0]!.email;
    await ctx.db.execute(sql`update users set permissions = '{}' where email = ${bystanderEmail}`);

    await ctx.db.execute(sql.raw(grantSql));

    const admin = (await ctx.db.execute(sql`select email from users where role = 'PLATFORM_ADMIN' and 'conversations.read' = any(permissions) limit 1`)) as unknown as {
      rows: { email: string }[];
    };
    expect(await permissionsOf(admin.rows[0]!.email)).toEqual(['conversations.read', 'conversations.write']);
    // The whole point of granting to readers: an admin who was never trusted with the reading is not
    // silently trusted with the writing.
    expect(await permissionsOf(bystanderEmail)).toEqual([]);
  });

  it('grants nothing when more than one account reads, because the line belongs to one person', async () => {
    await ctx.db.execute(sql`update users set permissions = array['conversations.read'] where role = 'PLATFORM_ADMIN'`);
    const other = (await ctx.db.execute(sql`
      select email from users where role <> 'PLATFORM_ADMIN' order by email limit 1
    `)) as unknown as { rows: { email: string }[] };
    const otherEmail = other.rows[0]!.email;
    await ctx.db.execute(sql`update users set permissions = array['conversations.read'] where email = ${otherEmail}`);

    await ctx.db.execute(sql.raw(grantSql));

    // Two readers is not a bigger grant, it is a decision nobody made: the migration says nothing and leaves
    // both accounts as they were.
    const { rows } = (await ctx.db.execute(sql`
      select count(*)::int as n from users where 'conversations.write' = any(permissions)
    `)) as unknown as { rows: { n: number }[] };
    expect(rows[0]!.n).toBe(0);
    await ctx.db.execute(sql`update users set permissions = '{}' where email = ${otherEmail}`);
  });

  it('is safe to apply twice, because a migration runs against a database that may already have it', async () => {
    await ctx.db.execute(sql.raw(grantSql));
    const { rows } = (await ctx.db.execute(sql`
      select permissions from users where 'conversations.write' = any(permissions)
    `)) as unknown as { rows: { permissions: string[] }[] };
    for (const row of rows) {
      expect(row.permissions.filter((permission) => permission === 'conversations.write')).toHaveLength(1);
    }
  });
});

describe('the route and the permission together', () => {
  it('lets a granted admin send, and refuses the same admin the moment write is taken away', async () => {
    await ctx.db.execute(sql`
      update users set permissions = array['conversations.read', 'conversations.write'] where role = 'PLATFORM_ADMIN'
    `);
    await ctx.db.execute(sql`delete from whatsapp_session`);
    await ctx.db.execute(sql`delete from whatsapp_messages`);
    await sessions.markLinked({ me: { id: `${LINE}:12@s.whatsapp.net` } }, LINE);
    await messages.recordInbound(LINE, {
      key: { id: 'in-1', remoteJid: JID, fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: 'hello' },
    });

    const before = process.env.WHATSAPP_SOCKET_ENABLED;
    process.env.WHATSAPP_SOCKET_ENABLED = 'true';
    try {
      const allowed = await request(ctx.http())
        .post(`/v1/admin/whatsapp/conversations/${encodeURIComponent(JID)}/messages`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ body: 'a reply', idempotencyKey: 'key-grant-01' });
      expect(allowed.status).toBe(202);

      await ctx.db.execute(sql`update users set permissions = array['conversations.read'] where role = 'PLATFORM_ADMIN'`);
      const refused = await request(ctx.http())
        .post(`/v1/admin/whatsapp/conversations/${encodeURIComponent(JID)}/messages`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ body: 'a second reply', idempotencyKey: 'key-grant-02' });
      expect(refused.status).toBe(403);
      expect(refused.body.permission).toBe('conversations.write');
    } finally {
      if (before === undefined) delete process.env.WHATSAPP_SOCKET_ENABLED;
      else process.env.WHATSAPP_SOCKET_ENABLED = before;
    }
  });
});
