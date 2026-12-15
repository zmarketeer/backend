import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';

/**
 * The console's three WhatsApp routes.
 *
 * The socket is not here - it lives in the worker - so what is tested is the contract between them: the
 * state as the row and the clock mean it, and the two requests written on the row for the worker to
 * answer. A route that returned "ok" instead of the state would leave the console with nothing to draw.
 */
let ctx: TestCtx;
let adminToken: string;
let ownerToken: string;
let sessions: WhatsAppSessionService;

beforeAll(async () => {
  ctx = await createTestApp();
  const seeded = await seededContext(ctx);
  adminToken = seeded.adminToken;
  ownerToken = seeded.ownerToken;
  sessions = new WhatsAppSessionService(ctx.db);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

const asAdmin = (method: 'get' | 'post', path: string) =>
  request(ctx.http())[method](path).set('Authorization', `Bearer ${adminToken}`);

describe('the admin WhatsApp routes', () => {
  it('refuses a caller who is not a platform admin', async () => {
    const res = await request(ctx.http())
      .get('/v1/admin/whatsapp/session')
      .set(headers(ownerToken, '00000000-0000-0000-0000-000000000000'));
    expect(res.status).toBe(403);
  });

  it('answers with the state a console can draw, and nothing it has to interpret', async () => {
    await ctx.db.execute(sql`delete from whatsapp_session`);
    const res = await asAdmin('get', '/v1/admin/whatsapp/session');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      state: 'NOT_LINKED',
      qr: null,
      linked: null,
      updatedAt: expect.any(String),
    });
  });

  it('leaves a pairing request on the row and says what the row means now, not that it will pair', async () => {
    await ctx.db.execute(sql`delete from whatsapp_session`);
    const res = await asAdmin('post', '/v1/admin/whatsapp/pair');
    expect(res.status).toBe(200);
    // The worker has not answered yet, so the honest answer is still NOT_LINKED: a console told "paired"
    // here would stop polling and show a screen that never fills.
    expect(res.body.state).toBe('NOT_LINKED');
    const { rows } = (await ctx.db.execute(sql`
      select pair_requested_at as "pairRequestedAt" from whatsapp_session limit 1
    `)) as unknown as { rows: { pairRequestedAt: string | null }[] };
    expect(rows[0]?.pairRequestedAt).toBeTruthy();
  });

  it('shows the code the worker stored, with the moment it stops working', async () => {
    await ctx.db.execute(sql`delete from whatsapp_session`);
    const expiresAt = new Date(Date.now() + 60_000);
    await sessions.writeQr('data:image/png;base64,AAAA', expiresAt);
    const res = await asAdmin('get', '/v1/admin/whatsapp/session');
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('WAITING_FOR_SCAN');
    expect(res.body.qr.imageDataUrl).toBe('data:image/png;base64,AAAA');
    expect(new Date(res.body.qr.expiresAt).getTime()).toBe(expiresAt.getTime());
  });

  it('leaves an unlink request on the row and keeps drawing the link until the socket has logged out', async () => {
    await ctx.db.execute(sql`delete from whatsapp_session`);
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    const res = await asAdmin('post', '/v1/admin/whatsapp/unlink');
    expect(res.status).toBe(200);
    // Still LINKED: the request is not the act, and a console that cleared the screen on the request would
    // claim a number is gone while it is still connected.
    expect(res.body.state).toBe('LINKED');
    expect(res.body.linked.phoneNumber).toBe('201000000000');
    const { rows } = (await ctx.db.execute(sql`
      select unlink_requested_at as "unlinkRequestedAt" from whatsapp_session limit 1
    `)) as unknown as { rows: { unlinkRequestedAt: string | null }[] };
    expect(rows[0]?.unlinkRequestedAt).toBeTruthy();
  });

  it('reads DISCONNECTED, not NOT_LINKED, when the credentials are there but the heartbeat is stale', async () => {
    await ctx.db.execute(sql`delete from whatsapp_session`);
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    await ctx.db.execute(sql`update whatsapp_session set heartbeat_at = now() - interval '5 minutes'`);
    const res = await asAdmin('get', '/v1/admin/whatsapp/session');
    expect(res.body.state).toBe('DISCONNECTED');
    expect(res.body.linked).toBeNull();
  });
});
