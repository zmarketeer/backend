import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, type TestCtx } from './helpers.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { DbAuthState } from '../src/modules/whatsapp/whatsapp-auth-state.js';

/**
 * Baileys' auth state living in Postgres.
 *
 * The library's own file-backed state is the one thing this deployment cannot use: no volume, and a new
 * container on every deploy. These cases are what that costs if it is wrong - the number logged out by
 * every release - so they check the two properties that prevent it: what is written is what comes back,
 * and the keys merge instead of replacing each other.
 */
let ctx: TestCtx;
let sessions: WhatsAppSessionService;

const clear = async () => {
  await ctx.db.delete(schema.whatsappSession).where(eq(schema.whatsappSession.singleton, true));
};

beforeAll(async () => {
  ctx = await createTestApp();
  sessions = ctx.app.get(WhatsAppSessionService);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the auth state survives a restart', () => {
  it('mints credentials when nothing has been paired, and keeps them once saved', async () => {
    await clear();
    const first = new DbAuthState(sessions);
    const state = await first.load();
    expect(state.creds.registrationId).toBeTruthy();

    await first.saveCreds();
    const row = await sessions.row();
    expect(row?.credsSealed).toBeTruthy();

    // A second instance is what a restarted container is: the same credentials, not a new identity.
    const second = new DbAuthState(sessions);
    const resumed = await second.load();
    expect(resumed.creds.registrationId).toBe(state.creds.registrationId);
  });

  it('merges key batches instead of replacing the ones it already has', async () => {
    await clear();
    const first = new DbAuthState(sessions);
    const state = await first.load();

    await state.keys.set({ 'pre-key': { '1': { public: 'a' } } } as never);
    await state.keys.set({ 'pre-key': { '2': { public: 'b' } }, session: { 'x': { record: 'c' } } } as never);

    const second = new DbAuthState(sessions);
    const resumed = await second.load();
    const preKeys = await resumed.keys.get('pre-key', ['1', '2']);
    expect(preKeys).toMatchObject({ '1': { public: 'a' }, '2': { public: 'b' } });
    // A type the second batch did not mention is still there.
    expect(await resumed.keys.get('session', ['x'])).toMatchObject({ x: { record: 'c' } });
  });

  it('keeps the keys and the credentials sealed in the row', async () => {
    await clear();
    const first = new DbAuthState(sessions);
    const state = await first.load();
    await first.saveCreds();
    await state.keys.set({ 'pre-key': { '1': { public: 'visible-if-leaked' } } } as never);

    const row = await sessions.row();
    expect(row?.keysSealed).toBeTruthy();
    expect(row?.keysSealed).not.toContain('visible-if-leaked');
    expect(row?.credsSealed).not.toContain('registrationId');
  });

  it('reports the number the link is registered to, without the device', async () => {
    await clear();
    const auth = new DbAuthState(sessions);
    const state = await auth.load();
    (state.creds as { me?: { id: string } }).me = { id: '201000000000:12@s.whatsapp.net' };
    expect(auth.registeredPhone()).toBe('201000000000');
  });
});
