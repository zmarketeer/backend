import request from 'supertest';
import { eq } from 'drizzle-orm';
import { CapturingTransport, MAIL_TRANSPORT, MailService, type MailReceipt, type MailTransport } from '../src/mail/mail.service.js';
import { sha256 } from '../src/common/crypto.js';
import { schema } from '../src/db/db.js';
import { InvitationsService } from '../src/modules/campaigns/invitations.service.js';
import { createTestApp, PASSWORD, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let mail: CapturingTransport;
let seed: Awaited<ReturnType<typeof seededContext>>;

const tokenFrom = (text: string) => {
  const match = text.match(/token=([a-f0-9]{64})/);
  if (!match) throw new Error('no reset token in the message: ' + text);
  return match[1]!;
};

beforeAll(async () => {
  ctx = await createTestApp();
  mail = ctx.app.get<CapturingTransport>(MAIL_TRANSPORT);
  seed = await seededContext(ctx, 4);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(() => {
  mail.sent.length = 0;
});

describe('password reset by email', () => {
  it('mails a single-use link to the account that owns the address, and answers the same for an unknown one', async () => {
    const known = await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner1@zmarketeer.com' });
    expect(known.status).toBe(202);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe('owner1@zmarketeer.com');
    expect(mail.sent[0]!.from).toContain('@');
    expect(mail.sent[0]!.text).toContain('reset-password?token=');

    const unknown = await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'nobody@zmarketeer.com' });
    expect(unknown.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(mail.sent).toHaveLength(1);
  });

  it('sends each account to the front door it can sign in at', async () => {
    // An influencer's account lives in the mobile app. A brand user's lives in the portal. The host is
    // chosen from the account, so the same route cannot send one of them to a page they cannot use.
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'influencer1@example.com' });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.text).toContain('https://mobile.oktomart.com/reset-password?token=');

    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner1@zmarketeer.com' });
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1]!.text).toContain('https://app.oktomart.com/reset-password?token=');

    // The platform's own account signs in at the console, and it used to be mailed the portal's link.
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'admin@zmarketeer.com' });
    expect(mail.sent).toHaveLength(3);
    expect(mail.sent[2]!.text).toContain('https://admin.oktomart.com/reset-password?token=');
  });

  it('sets the password, spends the link, and ends the sessions that existed before it', async () => {
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner1@zmarketeer.com' });
    const token = tokenFrom(mail.sent[0]!.text);

    const reset = await request(ctx.http()).post('/v1/auth/reset-password').send({ token, newPassword: 'new-password-1' });
    expect(reset.status).toBe(200);
    // The reset now also hands back a session; the agreement here is the status and the pair, and the
    // pair itself is pinned in its own case below.
    expect(reset.body).toMatchObject({ status: 'done' });
    expect(typeof reset.body.accessToken).toBe('string');

    // The new password works.
    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: 'new-password-1' });
    expect(login.status).toBe(200);

    // The token issued before the reset is refused: the password write bumped the epoch.
    const old = await request(ctx.http()).get('/v1/auth/me').set('Authorization', `Bearer ${seed.ownerToken}`);
    expect(old.status).toBe(401);

    // And the link itself is spent.
    const again = await request(ctx.http()).post('/v1/auth/reset-password').send({ token, newPassword: 'another-password-2' });
    expect(again.status).toBe(400);

    // Put the seeded password back so the rest of the suite keeps working.
    const restore = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: 'new-password-1' });
    await request(ctx.http())
      .patch('/v1/auth/password')
      .set('Authorization', `Bearer ${restore.body.accessToken}`)
      .send({ currentPassword: 'new-password-1', newPassword: PASSWORD });
  });

  /**
   * The figure is a setting, so it has to be read when the link is minted rather than at boot. This is
   * the test that would pass on the constant and fail on a cached read: the value is changed, and the
   * very next link has to carry both the new expiry and the new sentence.
   */
  it('mints the link, and writes its sentence, from the setting as it stands now', async () => {
    const setResetMinutes = (passwordResetMinutes: number) =>
      ctx.db
        .insert(schema.platformSettings)
        .values({ key: 'auth', value: { passwordResetMinutes } })
        .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: { passwordResetMinutes } } });
    await setResetMinutes(7);
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner1@zmarketeer.com' });
    const mail1 = mail.sent[mail.sent.length - 1]!;
    expect(mail1.text).toContain('الرابط صالح 7 دقيقة');

    const token = tokenFrom(mail1.text);
    const check = await request(ctx.http()).get('/v1/auth/reset-password/check').query({ token });
    expect(check.body).toEqual({ status: 'valid', resetMinutes: 7 });

    const [row] = await ctx.db
      .select({ expiresAt: schema.passwordResetTokens.expiresAt, createdAt: schema.passwordResetTokens.createdAt })
      .from(schema.passwordResetTokens)
      .where(eq(schema.passwordResetTokens.tokenHash, sha256(token)));
    const minutes = (row!.expiresAt.getTime() - row!.createdAt.getTime()) / 60000;
    expect(Math.round(minutes)).toBe(7);

    // And the change applies the other way too: nothing was cached from the first read.
    await setResetMinutes(45);
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner1@zmarketeer.com' });
    expect(mail.sent[mail.sent.length - 1]!.text).toContain('الرابط صالح 45 دقيقة');

    // Back to the schema's default, so the cases after this one read the same platform they did before.
    await setResetMinutes(30);
  });

  it('refuses a link that has expired', async () => {
    const raw = 'a'.repeat(64);
    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    await ctx.db.insert(schema.passwordResetTokens).values({
      userId: owner!.id,
      tokenHash: sha256(raw),
      expiresAt: new Date(Date.now() - 1000),
    });
    const res = await request(ctx.http()).post('/v1/auth/reset-password').send({ token: raw, newPassword: 'expired-link-1' });
    expect(res.status).toBe(400);
  });

  it('refuses a link that was never issued', async () => {
    const res = await request(ctx.http())
      .post('/v1/auth/reset-password')
      .send({ token: 'b'.repeat(64), newPassword: 'never-issued-1' });
    expect(res.status).toBe(400);
  });
});

describe('invitation email', () => {
  it('tells the invited influencer, at her own address, which campaign she was invited to', async () => {
    const [row] = await ctx.db
      .select({ id: schema.influencers.id, email: schema.users.email, fullName: schema.users.fullName })
      .from(schema.influencers)
      .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
      .limit(1);
    const invitations = ctx.app.get(InvitationsService);
    const invitationId = '3f1c9a52-0000-4000-8000-000000000001';
    await (invitations as any).dispatchInviteNotifications('Test campaign', [{ id: invitationId, influencerId: row!.id }]);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe(row!.email);
    expect(mail.sent[0]!.subject).toContain('Test campaign');
    // The link opens the invitation this message is about, not the list: the query string carries
    // that invitation's own id and nothing else.
    expect(mail.sent[0]!.text).toContain(`mobile.oktomart.com/invitations?invitation=${invitationId}`);
  });
});

describe('the address a mail links into', () => {
  it('reads the surface host from the setting, which wins over the environment', async () => {
    const setUrls = (mobileApp: string, adminApp = 'https://admin.oktomart.com') => {
      const value = { webApp: 'https://app.oktomart.com', mobileApp, adminApp };
      return ctx.db
        .insert(schema.platformSettings)
        .values({ key: 'urls', value })
        .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value } });
    };

    // An influencer's reset link goes to the mobile surface, and the host comes from the setting at the
    // moment the mail is written: a deploy is not needed to move it.
    const [influencer] = await ctx.db
      .select({ email: schema.users.email })
      .from(schema.influencers)
      .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
      .limit(1);
    await setUrls('https://staging-mobile.example.test');
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: influencer!.email });
    const influencerMail = mail.sent[mail.sent.length - 1]!;
    expect(influencerMail.text).toContain('https://staging-mobile.example.test/reset-password?token=');

    // A brand account is sent to the web surface, which is its own stored value.
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner1@zmarketeer.com' });
    expect(mail.sent[mail.sent.length - 1]!.text).toContain('https://app.oktomart.com/reset-password?token=');

    // What the console saved wins over the environment: a field an env var silently beats is not
    // controllable from the console, and this host is a product figure a screen owns.
    const before = process.env.MOBILE_APP_URL;
    process.env.MOBILE_APP_URL = 'https://override.example.test/';
    try {
      await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: influencer!.email });
      expect(mail.sent[mail.sent.length - 1]!.text).toContain('https://staging-mobile.example.test/reset-password?token=');

      // With nothing saved, the variable seeds the value - it is a seed, not a veto.
      await ctx.db.delete(schema.platformSettings).where(eq(schema.platformSettings.key, 'urls'));
      await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: influencer!.email });
      expect(mail.sent[mail.sent.length - 1]!.text).toContain('https://override.example.test/reset-password?token=');
    } finally {
      if (before === undefined) delete process.env.MOBILE_APP_URL;
      else process.env.MOBILE_APP_URL = before;
    }

    // And with neither saved nor seeded, the setting's own default answers, so a fresh database can
    // still write a mail before anyone opens the settings screen.
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: influencer!.email });
    expect(mail.sent[mail.sent.length - 1]!.text).toContain('https://mobile.oktomart.com/reset-password?token=');

    // Every surface, not just the influencer's: the admin app is a stored value too, and a reset link to
    // the wrong admin host is the one that looks fine until someone clicks it.
    await setUrls('https://mobile.oktomart.com', 'https://admin-staging.example.test');
    const [platformAdmin] = await ctx.db
      .select({ email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.role, 'PLATFORM_ADMIN'))
      .limit(1);
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: platformAdmin!.email });
    expect(mail.sent[mail.sent.length - 1]!.text).toContain('https://admin-staging.example.test/reset-password?token=');

    await setUrls('https://mobile.oktomart.com');
  });
});

describe('reset link check', () => {
  it('says whether a link can still be spent, without spending it', async () => {
    const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner2@zmarketeer.com'));
    const originalHash = owner!.passwordHash;

    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner2@zmarketeer.com' });
    const token = tokenFrom(mail.sent[0]!.text);

    // An earlier test in this file stores 30 to prove the figure travels with the setting. Put the rule back, so
    // this one is about the hour rather than about that value.
    await ctx.db
      .update(schema.platformSettings)
      .set({ value: { passwordResetMinutes: 60 } })
      .where(eq(schema.platformSettings.key, 'auth'));

    const before = await request(ctx.http()).get('/v1/auth/reset-password/check').query({ token });
    expect(before.status).toBe(200);
    // The verdict carries the figure the screen explains itself with, so the page never states a
    // duration of its own: 60 is the rule for a reset link, and the schema's default for an untouched platform.
    expect(before.body).toEqual({ status: 'valid', resetMinutes: 60 });

    const reset = await request(ctx.http()).post('/v1/auth/reset-password').send({ token, newPassword: 'after-check-1' });
    expect(reset.status).toBe(200);

    const used = await request(ctx.http()).get('/v1/auth/reset-password/check').query({ token });
    expect(used.status).toBe(410);
    expect(used.body).toEqual({ status: 'used', resetMinutes: 60 });

    const unknown = await request(ctx.http()).get('/v1/auth/reset-password/check').query({ token: 'c'.repeat(64) });
    expect(unknown.status).toBe(410);
    expect(unknown.body).toEqual({ status: 'unknown', resetMinutes: 60 });

    const stale = 'expired-token-000000000000000000000000000000000000000000000000';
    await ctx.db.insert(schema.passwordResetTokens).values({
      userId: owner!.id,
      tokenHash: sha256(stale),
      expiresAt: new Date(Date.now() - 60000),
    });
    const expired = await request(ctx.http()).get('/v1/auth/reset-password/check').query({ token: stale });
    expect(expired.status).toBe(410);
    expect(expired.body).toEqual({ status: 'expired', resetMinutes: 60 });

    await ctx.db.update(schema.users).set({ passwordHash: originalHash }).where(eq(schema.users.id, owner!.id));
  });
});


describe('the session a finished reset hands back', () => {
  it('returns a working pair, and the refresh token rotates like any other', async () => {
    // The screen's button says "save the password and sign in". Without a session it could only do
    // half of that, so the reset has to hand back the pair a login would.
    await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: 'owner2@zmarketeer.com' });
    const token = tokenFrom(mail.sent[0]!.text);

    const reset = await request(ctx.http()).post('/v1/auth/reset-password').send({ token, newPassword: 'reset-password-1' });
    expect(reset.status).toBe(200);
    expect(reset.body.status).toBe('done');
    expect(typeof reset.body.accessToken).toBe('string');
    expect(typeof reset.body.refreshToken).toBe('string');
    expect(reset.body.expiresIn).toBeGreaterThan(0);

    // The access token is a real one: it opens a route that needs a session.
    const me = await request(ctx.http()).get('/v1/auth/me').set({ Authorization: `Bearer ${reset.body.accessToken}` });
    expect(me.status).toBe(200);

    // The refresh token is an ordinary one, so rotation and revocation behave as they do after a login.
    const rotated = await request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken: reset.body.refreshToken });
    expect(rotated.status).toBe(200);
    expect(typeof rotated.body.refreshToken).toBe('string');
    expect(rotated.body.refreshToken).not.toBe(reset.body.refreshToken);
    // A twin request inside the thirty-second grace gets the pair the rotation issued, not a third one.
    // Past the window the same token is reuse and is refused; refresh-grace.spec.ts holds that line.
    const reused = await request(ctx.http()).post('/v1/auth/refresh').send({ refreshToken: reset.body.refreshToken });
    expect(reused.status).toBe(200);
    expect(reused.body.refreshToken).toBe(rotated.body.refreshToken);

    // The link stays single-use: the same token cannot mint a second session.
    const again = await request(ctx.http()).post('/v1/auth/reset-password').send({ token, newPassword: 'reset-password-2' });
    expect(again.status).toBe(400);
  });
});

describe('what the relay said about a message', () => {
  // The proof "email actually sends" needs the relay's own line. A send that resolves true with
  // nothing recorded cannot be told apart from one that never left the process.
  const withTransport = (receipt: MailReceipt | Error) => {
    const calls: Array<{ to: string; from: string }> = [];
    const transport: MailTransport = {
      async send(message, from) {
        calls.push({ to: message.to, from });
        if (receipt instanceof Error) throw receipt;
        return receipt;
      },
    };
    return { mail: new MailService(transport), calls };
  };

  it('reports a delivered message as sent and keeps the relay acceptance line', async () => {
    const { mail: service, calls } = withTransport({
      response: '250 2.0.0 Ok: queued as 4Xy1',
      accepted: ['someone@example.test'],
      rejected: [],
    });

    await expect(service.send({ to: 'someone@example.test', subject: 's', text: 't' })).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.to).toBe('someone@example.test');
    // The sender comes from configuration, not from the caller.
    expect(calls[0]!.from).toContain('@');
  });

  it('does not report a message the relay refused for its recipient as sent', async () => {
    // A 250 for the transaction with the recipient in `rejected` is a message nobody received.
    const { mail: service } = withTransport({
      response: '250 2.0.0 Ok',
      accepted: [],
      rejected: ['someone@example.test'],
    });

    await expect(service.send({ to: 'someone@example.test', subject: 's', text: 't' })).resolves.toBe(false);
  });

  it('answers false when the relay could not be reached', async () => {
    const { mail: service } = withTransport(new Error('ECONNREFUSED smtp-pulse.com:587'));

    await expect(service.send({ to: 'someone@example.test', subject: 's', text: 't' })).resolves.toBe(false);
  });
});
