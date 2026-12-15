import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, type TestCtx } from './helpers.js';
import { WHATSAPP_HEARTBEAT_STALE_MS, WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';

/**
 * The WhatsApp session row, before there is a socket.
 *
 * What matters here is the rule, not the transport: the state a console shows is derived from the row
 * and the clock, so a link that has gone quiet reads as disconnected instead of staying "linked"
 * because it once was. These cases pin that, and the two things that make it survivable: credentials
 * are sealed, and asking to pair twice does not start two pairings.
 */
let ctx: TestCtx;
let service: WhatsAppSessionService;

const clear = async () => {
  await ctx.db.delete(schema.whatsappSession).where(eq(schema.whatsappSession.singleton, true));
};

beforeAll(async () => {
  ctx = await createTestApp();
  service = ctx.app.get(WhatsAppSessionService);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('what the console is told', () => {
  it('says nothing is linked when there is no row at all', async () => {
    await clear();
    const view = await service.state();
    expect(view).toMatchObject({ state: 'NOT_LINKED', qr: null, linked: null });
  });

  it('shows the code while a pairing is waiting, with the expiry of that code', async () => {
    await clear();
    const expiresAt = new Date(Date.now() + 20_000);
    await service.writeQr('data:image/png;base64,AAAA', expiresAt);
    const view = await service.state();
    expect(view.state).toBe('WAITING_FOR_SCAN');
    expect(view.qr?.imageDataUrl).toBe('data:image/png;base64,AAAA');
    expect(view.qr?.expiresAt.toISOString()).toBe(expiresAt.toISOString());
  });

  it('stops calling it waiting once the code has expired', async () => {
    await clear();
    await service.writeQr('data:image/png;base64,AAAA', new Date(Date.now() - 1_000));
    // Nothing to scan and no credentials: the row is not linked, and it is not waiting either.
    expect((await service.state()).state).toBe('NOT_LINKED');
  });

  it('reads linked while the socket is beating, and disconnected the moment it stops', async () => {
    await clear();
    await service.markLinked({ noiseKey: 'x' }, '+201000000000');
    expect((await service.state()).state).toBe('LINKED');

    // A heartbeat older than the stale window is the same row and a different truth.
    const row = await service.row();
    await ctx.db
      .update(schema.whatsappSession)
      .set({ heartbeatAt: new Date(Date.now() - WHATSAPP_HEARTBEAT_STALE_MS - 5_000) })
      .where(eq(schema.whatsappSession.id, row!.id));
    const stale = await service.state();
    expect(stale.state).toBe('DISCONNECTED');
    // And it does not leak the number it can no longer reach.
    expect(stale.linked).toBeNull();
  });

  it('keeps the credentials and the code sealed in the row', async () => {
    await clear();
    await service.markLinked({ noiseKey: 'secret-noise-key' }, '+201000000000');
    const row = await service.row();
    expect(row!.credsSealed).toBeTruthy();
    expect(row!.credsSealed).not.toContain('secret-noise-key');
    // The state still reads the number, which proves the seal opens with the deployment's key.
    expect((await service.state()).linked?.phoneNumber).toBe('+201000000000');
  });

  it('does not start a second pairing while one is already waiting', async () => {
    await clear();
    const first = await service.requestPair();
    // Asked, but no code exists yet: there is nothing to scan, so the state is still NOT_LINKED. The
    // contract has four states and a fifth one invented for a second of latency would be a fifth thing
    // every console has to handle.
    expect(first.state).toBe('NOT_LINKED');
    expect((await service.row())!.pairRequestedAt).toBeTruthy();

    await service.writeQr('data:image/png;base64,BBBB', new Date(Date.now() + 20_000));
    const second = await service.requestPair();
    // The code already in flight is the answer, and the request that would replace it is not written.
    expect(second.state).toBe('WAITING_FOR_SCAN');
    expect(second.qr?.imageDataUrl).toBe('data:image/png;base64,BBBB');
    // The code answered the request, so nothing is outstanding any more: the console reads "no request"
    // beside a code it can draw, and a request that landed but was never answered stays the only way to
    // see a stuck worker.
    expect((await service.row())!.pairRequestedAt).toBeNull();
  });
});
