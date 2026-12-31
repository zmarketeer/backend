import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { randomInt } from 'node:crypto';
import { openWith, randomToken, sealWith, sha256 } from '../../common/crypto.js';
import { hashPassword, passwordProblem, verifyPassword } from '../../common/password.js';
import { loadConfig } from '../../config.js';
import { DB, schema, type Db } from '../../db/db.js';
import { BrandsService } from '../brands/brands.service.js';
import { MailService } from '../../mail/mail.service.js';
import { appUrl } from '../platform/app-urls.js';
import { SettingsService } from '../platform/settings.service.js';
import { deliverOtp, describeAttempts, OtpUndeliverableError } from './otp/channels.js';
import { EmailOtpSender, SmsOtpSender, WhatsAppOtpSender } from './otp/senders.js';
import { WhatsAppQueueTransport } from './otp/whatsapp-queue.transport.js';
import { WhatsAppOtpDispatchService } from '../whatsapp/whatsapp-otp-dispatch.service.js';
import { WhatsAppConversationsService } from '../whatsapp/whatsapp-conversations.service.js';
import { WhatsAppSessionService } from '../whatsapp/whatsapp-session.service.js';

export const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  fullName: z.string().min(1),
  organizationName: z.string().min(1),
  // Optional: an institution signs up with its own name, and its first brand takes that name.
  brandName: z.string().min(1).optional(),
  countryCode: z.string().length(2).default('EG'),
  // Kept loose on purpose: the same number is stored in several formats across the two countries.
  mobile: z.string().min(6).max(24).optional(),
});
/**
 * An influencer creates her own account. Country and city are required: advertisers classify the
 * people they invite by where they are, and a profile without them is one nobody can place.
 */
export const influencerSignupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  fullName: z.string().trim().min(1).max(120),
  countryCode: z.string().length(2),
  city: z.string().trim().min(1).max(80),
  mobile: z.string().min(6).max(24).optional(),
  /**
   * The moment she ticked the consent box, sent by the app that draws it.
   *
   * Optional here, and deliberately not defaulted: a signup that arrives without it records no acceptance, and
   * filling in "now" would be this server writing a consent nobody gave - the exact artefact a dispute would read
   * as evidence. The app refuses to submit without the box, so in practice this arrives; an older client that does
   * not send it still signs up, and its account simply says the acceptance is unknown.
   */
  // An offset is accepted as well as a Z: the app sends `toISOString()`, but a client in Cairo writing
  // `+02:00` is stating the same instant, and refusing it would be a refusal about punctuation.
  termsAcceptedAt: z.string().datetime({ offset: true }).optional(),
});
export type InfluencerSignupInput = z.infer<typeof influencerSignupSchema>;

export const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

/**
 * How long a reset link lives: one hour.
 *
 * The platform's rule, not a deployment's preference. The console setting is read for the number the page shows
 * and can shorten this, never lengthen it, so a value typed into a settings form cannot reopen a link that the
 * product promises to close. Every check below uses this ceiling as well as the expiry stored on the row, which
 * is what makes a link issued under an older, longer setting die on the new clock rather than keeping its old life.
 */
export const RESET_LINK_MINUTES = 60;

/** The window a link actually gets: the rule, or a shorter value an operator chose. */
export function resetLinkMinutes(setting: number): number {
  return Math.max(1, Math.min(setting, RESET_LINK_MINUTES));
}

/**
 * Whether a link is dead, by the clock.
 *
 * Two expiries, and the earlier one wins: the one written on the row when it was issued, and the rule's ceiling
 * counted from the row's own creation. A row issued while the setting allowed a day therefore expires at its
 * hour, without a migration having to rewrite rows that are already in people's inboxes.
 */
export function resetLinkExpired(
  row: { createdAt: Date; expiresAt: Date },
  now: Date = new Date(),
): boolean {
  const byRow = row.expiresAt.getTime();
  const byRule = row.createdAt.getTime() + RESET_LINK_MINUTES * 60 * 1000;
  return Math.min(byRow, byRule) <= now.getTime();
}

/**
 * A password the rule refuses, in the shape the forms already read.
 *
 * `issues[0].path` names the field so the screen can mark it, and the message is the Arabic sentence naming the check
 * that failed - the same envelope `campaigns.service.ts:dateRefusal` uses, because a client that has to read two
 * refusal shapes has two chances to get one wrong.
 */
export function passwordRefusal(message: string) {
  return new BadRequestException({
    message: 'Validation failed',
    code: 'PASSWORD_REJECTED',
    issues: [{ code: 'PASSWORD_REJECTED', path: ['newPassword'], message }],
  });
}

export const forgotPasswordSchema = z.object({ email: z.string().email() });
export const resetPasswordSchema = z.object({ token: z.string().min(20), newPassword: z.string().min(8) });
/**
 * The verdict on a link, and the figure the page needs to explain it. A screen that says "the link is
 * valid for 30 minutes" while the setting says 45 is the product lying in a new way, so the number
 * travels with the answer instead of being copied into the page.
 */
export const resetCheckSchema = z.object({
  status: z.enum(['valid', 'expired', 'used', 'unknown']),
  // Bounded by the rule, not by a setting: an unbounded integer renders as 9007199254740991 in the document, and
  // a figure above the hour would be a page promising a link that the server has already closed.
  resetMinutes: z.number().int().min(1).max(RESET_LINK_MINUTES),
});


/**
 * The answer to a request for a link. `resetMinutes` is the figure the page repeats back to the
 * reader, taken from the setting at the moment the link was minted: a page that states a duration of
 * its own is the product disagreeing with itself the first time the setting moves.
 */
export const resetAcceptedSchema = z.object({
  status: z.literal('accepted'),
  resetMinutes: z.number().int().min(1).max(RESET_LINK_MINUTES),
});
/**
 * A finished reset hands back a session. Someone who just proved control of the mailbox and chose a
 * new password has earned one, and a screen whose button says "save the password and sign in" cannot
 * do the second half without it. The refresh token is an ordinary one: same rotation, same revocation.
 */
export const resetDoneSchema = z.object({
  status: z.literal('done'),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number().int(),
});

/** Changing your own password: the current one proves the person, the new one has to be long enough. */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});
export const switchBrandSchema = z.object({
  refreshToken: z.string().min(20),
  brandId: z.string().uuid(),
  // The branch a branch staff member works in, for one assigned to several. Switching to the same brand with a
  // different branch is how they move between their branches.
  branchId: z.string().uuid().optional(),
});

export const refreshSchema = z.object({ refreshToken: z.string().min(1) });

/** The wire shape of a signed-in session. Never built from the user row: passwordHash stays home. */
export const tokenPairSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  // A bounded integer with a realistic example: unbounded renders as 9007199254740991 and
  // bounded-but-exampleless renders as the ceiling, both of which read like a bug in the docs.
  expiresIn: z.number().int().min(0).max(31_536_000).meta({ examples: [900] }),
});

export const signupResponseSchema = tokenPairSchema.extend({ brandId: z.string().uuid() });

// The signup answers with a session so she is signed in on submit, and with the state of the profile
// it created: PENDING, which is the one thing the app has to tell her.
export const influencerSignupResponseSchema = tokenPairSchema.extend({
  influencerId: z.string().uuid(),
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
});

export const currentUserSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'MARKETING_MANAGER', 'FINANCE_MANAGER', 'INFLUENCER', 'PLATFORM_ADMIN']),
  email: z.string().email(),
  fullName: z.string(),
  mobile: z.string().nullable(),
  /** What this account may do inside its role. Named codes, never a role guess. */
  permissions: z.array(z.string()),
});
export const updateMeSchema = z
  .object({
    fullName: z.string().trim().min(1).max(120).optional(),
    // Spaces are stripped before the check, so "+20 100 000 0000" is accepted and stored without
    // them; the leading + is kept so the country code survives.
    mobile: z
      .preprocess(
        (value) => (typeof value === 'string' ? value.replace(/\s+/g, '') : value),
        z.string().regex(/^\+?[0-9]{8,15}$/, 'mobile must be digits, optionally with a leading +').nullable(),
      )
      .optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update' });

export type SignupInput = z.infer<typeof signupSchema>;



@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly cfg = loadConfig();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly jwt: JwtService,
    private readonly brands: BrandsService,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly whatsappSessions: WhatsAppSessionService,
    private readonly whatsappConversations: WhatsAppConversationsService,
    private readonly whatsappOtpDispatch: WhatsAppOtpDispatchService,
  ) {}

  /**
   * The signed-in person's own record. The token carries the id and the role only, so the account
   * screen reads the name, email and mobile from here rather than printing a dash for its own user.
   */
  async profile(userId: string) {
    const [row] = await this.db
      // The caller's own permissions travel with the profile so a screen can draw only the controls that
      // will work: a console that shows a button the api refuses is a button that teaches people the feature
      // is broken. The api still decides; this is what it tells the screen it will decide.
      .select({
        id: schema.users.id,
        role: schema.users.role,
        email: schema.users.email,
        fullName: schema.users.fullName,
        mobile: schema.users.mobile,
        permissions: schema.users.permissions,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!row) throw new NotFoundException('User not found');
    return row;
  }

  /** A person may change their own name and mobile. The email is the login and stays put. */
  async updateOwnProfile(userId: string, input: { fullName?: string; mobile?: string | null }) {
    const [row] = await this.db
      .update(schema.users)
      .set({
        ...(input.fullName !== undefined ? { fullName: input.fullName.trim() } : {}),
        ...(input.mobile !== undefined ? { mobile: input.mobile?.replace(/\s+/g, '') || null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id, role: schema.users.role, email: schema.users.email, fullName: schema.users.fullName, mobile: schema.users.mobile });
    if (!row) throw new NotFoundException('User not found');
    return row;
  }

  /** Self-serve brand signup: user, organization, brand and the default branch. */
  async signup(input: SignupInput) {
    const [existing] = await this.db.select({ id: schema.users.id }).from(schema.users).where(sql`lower(${schema.users.email}) = lower(${input.email})`);
    if (existing) throw new ConflictException('Email already registered');

    const passwordHash = await hashPassword(input.password);
    const created = await this.db.transaction(async (tx) => {
      const [user] = await tx.insert(schema.users).values({ email: input.email, passwordHash, fullName: input.fullName, mobile: input.mobile ?? null, role: 'ORG_OWNER' }).returning();
      const [org] = await tx.insert(schema.organizations).values({ name: input.organizationName, ownerUserId: user.id }).returning();
      // The default is applied here, before the brand row is written, so a caller that sends only the
      // institution name still gets a brand with a real name rather than an empty one.
      const brand = await this.brands.createBrandWithDefaultBranch(tx as unknown as Db, { organizationId: org.id, name: input.brandName ?? input.organizationName, countryCode: input.countryCode });
      await tx.insert(schema.brandMembers).values({ userId: user.id, brandId: brand.id, role: 'ORG_OWNER' });
      return { user, brandId: brand.id };
    });
    return { ...(await this.issueTokens(created.user.id, created.user.role, { brandId: created.brandId })), brandId: created.brandId };
  }

  /**
   * The version of the terms page that is published right now.
   *
   * Read from the CMS row rather than from a constant, because the version is a property of the text a visitor is
   * shown: when somebody publishes a new one, the next signup records the new one and every account keeps the
   * version it agreed to. Null when the page has never been published in Arabic - an unknown version is better
   * than a wrong one, and the account still records the time.
   */
  private async publishedTermsVersion(exec: Db): Promise<string | null> {
    const [row] = await exec
      .select({ version: sql<string | null>`${schema.cmsPages.published} ->> 'version'` })
      .from(schema.cmsPages)
      .where(and(eq(schema.cmsPages.pageKey, 'terms'), eq(schema.cmsPages.locale, 'ar')))
      .limit(1);
    return row?.version ?? null;
  }

  /**
   * Influencer self signup: one user with the INFLUENCER role and one profile, created together.
   *
   * The profile starts PENDING and hidden, so nothing about her reaches an advertiser until the
   * platform approves her (influencers.service and campaigns.service read only APPROVED profiles).
   * No email confirmation stands between the form and a working account: the account is complete on
   * submit, so a mailer that is not configured yet cannot leave half a person behind.
   */
  async signupInfluencer(input: InfluencerSignupInput) {
    const country = input.countryCode.trim().toUpperCase();
    const [existing] = await this.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = lower(${input.email.trim()})`);
    if (existing) throw new ConflictException('Email already registered');
    // The country is a foreign key, so an unknown code would otherwise fail as a database error
    // rather than as the bad request it is.
    const [known] = await this.db.select({ code: schema.countries.code }).from(schema.countries).where(eq(schema.countries.code, country));
    if (!known) throw new BadRequestException('Unknown country');

    const passwordHash = await hashPassword(input.password);
    const created = await this.db.transaction(async (tx) => {
      const [user] = await tx
        .insert(schema.users)
        .values({
          email: input.email.trim(),
          passwordHash,
          fullName: input.fullName,
          mobile: input.mobile?.replace(/\s+/g, '') || null,
          role: 'INFLUENCER',
        })
        .returning();
      const [profile] = await tx
        .insert(schema.influencers)
        .values({
          userId: user.id,
          displayName: input.fullName,
          countryCode: country,
          city: input.city,
          // Pending is what keeps her out of discovery: the advertiser-facing queries already require
          // APPROVED. Hiding her here as well made approval unable to publish her without also
          // undoing an operator's مخفي من الاكتشاف, so visibility starts at its default and stays a
          // human's decision from there.
          approvalStatus: 'PENDING',
          // Recorded, not inferred: the time is hers, the version is the text the site was publishing when she
          // ticked the box. Null in both when the client sent no acceptance, which is a fact worth keeping.
          termsAcceptedAt: input.termsAcceptedAt ? new Date(input.termsAcceptedAt) : null,
          // The server's own reading of "now", recorded beside the claim rather than instead of it: the claim is
          // what her device said when she ticked the box, and this is when the claim arrived. A device clock can be
          // years out and a request can be made by hand, so the version below is the one published at THIS moment.
          termsReceivedAt: input.termsAcceptedAt ? new Date() : null,
          termsVersion: input.termsAcceptedAt ? await this.publishedTermsVersion(tx) : null,
        })
        .returning({ id: schema.influencers.id, approvalStatus: schema.influencers.approvalStatus });
      return { user, profile };
    });
    return {
      ...(await this.issueTokens(created.user.id, created.user.role)),
      influencerId: created.profile.id,
      approvalStatus: created.profile.approvalStatus,
    };
  }

  async login(email: string, password: string) {
    const [user] = await this.db.select().from(schema.users).where(sql`lower(${schema.users.email}) = lower(${email})`);
    if (!user || !user.isActive || !(await verifyPassword(password, user.passwordHash))) throw new UnauthorizedException('Invalid credentials');
    // An organization that is switched off takes its people with it. Said as its own refusal, because
    // "wrong password" for a correct password is a person retyping it forever.
    if (await this.organizationSuspended(user.id)) throw new UnauthorizedException('حساب المنظمة موقوف. تواصل مع مسؤول المنصة.');
    return this.issueTokens(user.id, user.role, await this.defaultScope(user.id, user.role));
  }

  /**
   * Whether every organization this account belongs to is suspended.
   *
   * Membership is the two ways it exists: owning the organization, or being on a brand inside it. An
   * account with no organization at all (an influencer, a platform admin) is never suspended by this
   * rule, and one suspended organization among an active one leaves the account able to sign in: the
   * refusal is only for a person whose every door is shut.
   */
  private async organizationSuspended(userId: string): Promise<boolean> {
    const result = (await this.db.execute(sql`
      select
        exists (
          select 1 from organizations o
          where o.owner_user_id = ${userId}::uuid
             or exists (select 1 from brand_members m join brands b on b.id = m.brand_id
                        where m.user_id = ${userId}::uuid and b.organization_id = o.id)
        ) as "hasOrg",
        exists (
          select 1 from organizations o
          where o.is_active and (
            o.owner_user_id = ${userId}::uuid
            or exists (select 1 from brand_members m join brands b on b.id = m.brand_id
                       where m.user_id = ${userId}::uuid and b.organization_id = o.id)
          )
        ) as "hasActiveOrg"
    `)) as unknown as { rows?: { hasOrg: boolean; hasActiveOrg: boolean }[] };
    const row = (result.rows ?? (result as unknown as { hasOrg: boolean; hasActiveOrg: boolean }[]))[0];
    return Boolean(row?.hasOrg) && !row?.hasActiveOrg;
  }

  /**
   * How long a rotation may be replayed, and the only window in which one may be.
   *
   * A browser fires several requests from one page load, and when the access token has expired every
   * one of them exchanges the same refresh token. The first exchange revokes it, so without this the
   * second is refused and a refusal is what ends a session: the brand is signed out mid-work by two
   * requests starting together. Clients hold a single in-flight refresh for their own case; this is the
   * case no client can cover, two replicas or two clients racing the same session.
   */
  private static readonly REFRESH_GRACE_MS = 30_000;

  async refresh(refreshToken: string) {
    const tokenHash = sha256(refreshToken);
    const [row] = await this.db
      .select()
      .from(schema.refreshTokens)
      .where(eq(schema.refreshTokens.tokenHash, tokenHash));
    if (!row || row.expiresAt < new Date()) throw new UnauthorizedException('Invalid refresh token');
    if (row.revokedAt) return this.replayRotation(row, refreshToken);

    await this.db.update(schema.refreshTokens).set({ revokedAt: new Date() }).where(eq(schema.refreshTokens.id, row.id));
    const [user] = await this.db.select().from(schema.users).where(eq(schema.users.id, row.userId));
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid refresh token');
    if (await this.organizationSuspended(user.id)) throw new UnauthorizedException('حساب المنظمة موقوف. تواصل مع مسؤول المنصة.');
    // The same scope the session was signed in under: a refresh is not a chance to change brand, and a
    // token that came back without the claim would land the next request on nothing.
    const pair = await this.issueTokens(user.id, user.role, { brandId: row.brandId, branchId: row.branchId });
    // Remember what this rotation issued, sealed under the token it just spent, so the twin request
    // holding the same token gets this pair rather than a refusal or a third generation.
    await this.db
      .update(schema.refreshTokens)
      .set({
        graceCipher: sealWith(refreshToken, JSON.stringify({ accessToken: pair.accessToken, refreshToken: pair.refreshToken })),
        graceUntil: new Date(Date.now() + AuthService.REFRESH_GRACE_MS),
      })
      .where(eq(schema.refreshTokens.id, row.id));
    return pair;
  }

  /**
   * A refresh token that was already spent, answered from the rotation that spent it.
   *
   * Three conditions, and nothing looser: this row was the immediately previous generation, the window
   * is still open, and the seal opens under the token presented. The pair handed back is the one the
   * rotation issued, never a new one: minting a third would revoke the pair the first caller is now
   * holding, and the next request would sign that caller out, which is the bug this exists to end.
   * Anything else is reuse and is refused exactly as it is today.
   */
  private async replayRotation(row: typeof schema.refreshTokens.$inferSelect, presented: string) {
    const now = Date.now();
    if (!row.graceCipher || !row.graceUntil || row.graceUntil.getTime() < now) throw new UnauthorizedException('Invalid refresh token');
    const opened = openWith(presented, row.graceCipher);
    if (!opened) throw new UnauthorizedException('Invalid refresh token');
    const pair = JSON.parse(opened) as { accessToken: string; refreshToken: string };

    // The pair is only worth returning while the session it belongs to is still good: a password change
    // or a suspension between the rotation and the replay must not be undone by the grace.
    const [successor] = await this.db
      .select()
      .from(schema.refreshTokens)
      .where(eq(schema.refreshTokens.tokenHash, sha256(pair.refreshToken)));
    if (!successor || successor.revokedAt || successor.expiresAt < new Date()) throw new UnauthorizedException('Invalid refresh token');
    const [user] = await this.db.select().from(schema.users).where(eq(schema.users.id, row.userId));
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid refresh token');
    if (await this.organizationSuspended(user.id)) throw new UnauthorizedException('حساب المنظمة موقوف. تواصل مع مسؤول المنصة.');

    // Observable on purpose: if this fires all day the clients are still racing, and that is a bug to
    // see rather than a papered-over one. The session id and the delay, never a token value.
    const lateMs = row.revokedAt ? now - row.revokedAt.getTime() : 0;
    this.logger.log(`refresh grace: session ${row.id} replayed ${(lateMs / 1000).toFixed(1)}s after its rotation`);
    return { accessToken: pair.accessToken, refreshToken: pair.refreshToken, expiresIn: this.cfg.JWT_ACCESS_TTL_SECONDS };
  }

  /**
   * Change your own password. The write is what ends the sessions: the users_password_change trigger
   * bumps session_epoch and revokes every refresh token of that user, so this works identically for a
   * password set here and for one set by hand in SQL, which is how the seeded accounts were rotated.
   * The caller gets a fresh pair so the person changing it is not signed out of the tab they did it in.
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const [user] = await this.db.select().from(schema.users).where(eq(schema.users.id, userId));
    if (!user || !user.isActive || !(await verifyPassword(currentPassword, user.passwordHash))) {
      throw new UnauthorizedException('Current password is wrong');
    }
    if (await verifyPassword(newPassword, user.passwordHash)) {
      throw new BadRequestException('The new password is the current one');
    }
    // The rule the form draws, enforced where it counts: the same check the reset link runs, with the person's own
    // name and address as the two things a password may not contain.
    const problem = passwordProblem(newPassword, { email: user.email, fullName: user.fullName });
    if (problem) throw passwordRefusal(problem);
    await this.db
      .update(schema.users)
      .set({ passwordHash: await hashPassword(newPassword), updatedAt: new Date() })
      .where(eq(schema.users.id, userId));
    return this.issueTokens(userId, user.role, await this.defaultScope(userId, user.role));
  }

  /**
   * The front door a reset link opens, chosen from the app the account signs in to rather than from
   * the request. There are three of them and each account belongs to exactly one: an influencer's
   * account lives in the mobile app, a brand's in the portal, the platform's in the console. Sending a
   * console account to the portal handed it a page it cannot sign in on, and the person reading that
   * mail is by definition locked out already, so the link is the only way back in. The role is read
   * only to tell the three apart; it is not a guess about where someone works.
   */
  private async resetLinkBase(user: { role: string }): Promise<string> {
    // The host in a mail is a product figure now, read from the setting at the moment the mail is
    // written, with the env var winning when it is set (app-urls.ts).
    if (user.role === 'INFLUENCER') return appUrl(this.settings, 'mobile');
    if (user.role === 'PLATFORM_ADMIN') return appUrl(this.settings, 'admin');
    return appUrl(this.settings, 'web');
  }

  /**
   * Sends a reset link to the account that owns the address, and answers the same way whether or not
   * one exists: a route that says "no such account" is a way to find out who is registered here.
   */
  async forgotPassword(email: string): Promise<{ resetMinutes: number }> {
    const [user] = await this.db
      .select()
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = lower(${email})`);
    // Read at the moment the link is minted, not at boot: a value changed in the console has to apply to the
    // next link, and the sentence in the mail is built from the same number the expiry uses. The rule caps it,
    // so what the mail promises and what the row enforces are the same figure.
    const passwordResetMinutes = resetLinkMinutes((await this.settings.get('auth')).passwordResetMinutes);
    if (!user || !user.isActive) return { resetMinutes: passwordResetMinutes };
    const raw = randomToken(32);
    await this.db.insert(schema.passwordResetTokens).values({
      userId: user.id,
      tokenHash: sha256(raw),
      expiresAt: new Date(Date.now() + passwordResetMinutes * 60 * 1000),
    });
    const link = `${await this.resetLinkBase(user)}/reset-password?token=${raw}`;
    await this.mail.send({
      to: user.email,
      subject: 'إعادة تعيين كلمة المرور',
      text:
        `مرحبًا ${user.fullName},\n\n` +
        'طلبت إعادة تعيين كلمة المرور لحسابك في ZMarketeer.\n' +
        `افتح هذا الرابط لتعيين كلمة مرور جديدة:\n${link}\n\n` +
        `الرابط صالح ${passwordResetMinutes} دقيقة ويُستخدم مرة واحدة. إن لم تطلب ذلك فتجاهل هذه الرسالة، وكلمة مرورك تبقى كما هي.\n`,
    });
    return { resetMinutes: passwordResetMinutes };
  }

  /**
   * Answers whether a reset link can still be spent, without spending it. The page asks before the
   * person types a password, so a dead link is not discovered after the work. Read-only: nothing is
   * written, nothing is consumed, and no mail is sent.
   */
  async checkResetToken(token: string) {
    const [row] = await this.db
      .select({
        usedAt: schema.passwordResetTokens.usedAt,
        expiresAt: schema.passwordResetTokens.expiresAt,
        createdAt: schema.passwordResetTokens.createdAt,
      })
      .from(schema.passwordResetTokens)
      .where(eq(schema.passwordResetTokens.tokenHash, sha256(token)));
    // The figure travels with every verdict, including a dead link: the screen that says the link is
    // gone is the one that also has to say how long a link lives.
    const resetMinutes = resetLinkMinutes((await this.settings.get('auth')).passwordResetMinutes);
    if (!row) return { status: 'unknown' as const, resetMinutes };
    if (row.usedAt) return { status: 'used' as const, resetMinutes };
    if (resetLinkExpired(row)) return { status: 'expired' as const, resetMinutes };
    return { status: 'valid' as const, resetMinutes };
  }

  /**
   * Spends a reset link and sets the new password. The link is spent before the write and only if
   * nobody spent it first, so the same link cannot be used twice even by two requests racing.
   * The password write is what ends the sessions: the trigger on users bumps the epoch and revokes
   * the open refresh tokens, exactly as it does for a signed-in password change.
   */
  async resetPassword(token: string, newPassword: string) {
    const invalid = new BadRequestException('The reset link is invalid or has expired');
    // One transaction: the link is spent, the password is written, and the session the screen needs is
    // minted. The order inside it matters. The password write fires the trigger that revokes every
    // refresh token of the account, so a pair minted before that write would be dead on arrival; it is
    // minted after, which is also why signing out everywhere still works afterwards.
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.passwordResetTokens)
        .where(eq(schema.passwordResetTokens.tokenHash, sha256(token)));
      // The same two expiries as the read above, so a link cannot be refused by one path and accepted by the other.
      if (!row || row.usedAt || resetLinkExpired(row)) throw invalid;
      const spent = await tx
        .update(schema.passwordResetTokens)
        .set({ usedAt: new Date() })
        .where(and(eq(schema.passwordResetTokens.id, row.id), isNull(schema.passwordResetTokens.usedAt)))
        .returning({ id: schema.passwordResetTokens.id });
      if (spent.length === 0) throw invalid;
      // Read before the write, because the policy needs the account it is being set on: a password that contains
      // the person's own name or address is the first guess anyone makes.
      const [account] = await tx
        .select({ email: schema.users.email, fullName: schema.users.fullName })
        .from(schema.users)
        .where(eq(schema.users.id, row.userId));
      const problem = passwordProblem(newPassword, { email: account?.email ?? null, fullName: account?.fullName ?? null });
      if (problem) throw passwordRefusal(problem);
      const passwordHash = await hashPassword(newPassword);
      const [user] = await tx
        .update(schema.users)
        .set({ passwordHash, updatedAt: new Date() })
        .where(eq(schema.users.id, row.userId))
        .returning({ id: schema.users.id, role: schema.users.role });
      if (!user) throw invalid;
      // The scope is read before the token is minted in this transaction: the membership is not what the
      // reset changes, and a session that came back without its brand would land on nothing.
      const scope = await this.defaultScope(user.id, user.role, tx as unknown as Db);
      const pair = await this.issueTokens(user.id, user.role, scope, tx);
      return { status: 'done' as const, ...pair };
    });
  }

  /**
   * Issues an access/refresh pair. Public so invite acceptance can sign the user in, and it takes the
   * connection it should write through, so a caller inside a transaction mints the refresh token in
   * that same transaction instead of on a second connection that cannot see it.
   */
  /**
   * Ask for a login code.
   *
   * The answer is the same whether or not the address has an account, so the route cannot be used to
   * find out who is registered - the same rule the password-reset route follows. What differs is
   * invisible: a real account gets a code, an unknown address gets nothing.
   */
  async requestLoginCode(email: string) {
    const settings = await this.settings.get('otp');
    const [user] = await this.db
      .select({ id: schema.users.id, email: schema.users.email, isActive: schema.users.isActive, mobile: schema.users.mobile })
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = lower(${email})`);

    // The wait between requests is on the row rather than in memory, so a restart cannot hand somebody a
    // fresh budget of codes.
    if (user) {
      const [recent] = await this.db
        .select({ createdAt: schema.loginCodes.createdAt })
        .from(schema.loginCodes)
        .where(and(eq(schema.loginCodes.userId, user.id), isNull(schema.loginCodes.consumedAt)))
        .orderBy(sql`${schema.loginCodes.createdAt} desc`)
        .limit(1);
      if (recent) {
        const waitedSeconds = Math.floor((Date.now() - recent.createdAt.getTime()) / 1000);
        if (waitedSeconds < settings.resendWaitSeconds) {
          throw new ConflictException({
            code: 'OTP_RESEND_TOO_SOON',
            message: `A code was just sent. Wait ${settings.resendWaitSeconds - waitedSeconds} seconds before asking for another.`,
            retryAfterSeconds: settings.resendWaitSeconds - waitedSeconds,
          });
        }
      }
    }

    if (!user || !user.isActive) return { accepted: true, channel: null, expiresInMinutes: settings.lifetimeMinutes };

    const code = String(randomInt(0, 10 ** settings.codeLength)).padStart(settings.codeLength, '0');
    const expiresAt = new Date(Date.now() + settings.lifetimeMinutes * 60_000);
    // The hash carries the user id, so a code hash from one account can never match another's.
    const codeHash = sha256(`${user.id}:${code}`);

    // WhatsApp first, over the platform's own linked line, then email. The transport waits for the worker to
    // confirm the send, so a queued code is never reported as a delivered one, and a line that is down refuses
    // with the state it is in rather than accepting a code nobody will receive (#325).
    const senders = [
      new WhatsAppOtpSender(
        new WhatsAppQueueTransport(this.whatsappSessions, this.whatsappConversations, this.whatsappOtpDispatch),
      ),
      new EmailOtpSender(this.mail),
      new SmsOtpSender(null),
    ];
    let delivered;
    try {
      delivered = await deliverOtp({
        senders,
        settings: settings.channels,
        // The person's own number: without it the WhatsApp channel has no address and is skipped, which is the
        // honest outcome for an account with no mobile rather than a channel that silently never fires.
        to: { email: user.email, phone: user.mobile ?? null },
        code,
        lifetimeMinutes: settings.lifetimeMinutes,
      });
    } catch (err) {
      // Nothing was sent, so nothing is recorded: a row with no delivery behind it would let the next
      // request think a code is in flight when nobody ever received one.
      if (err instanceof OtpUndeliverableError) {
        throw new ConflictException({ code: 'OTP_CHANNEL_NOT_CONNECTED', message: err.message, attempts: err.attempts });
      }
      throw err;
    }

    await this.db.insert(schema.loginCodes).values({ userId: user.id, codeHash, channel: delivered.channel, expiresAt });
    // Written for every request, not only failures: the case worth reading later is the one that
    // "worked" by falling through a channel that could not send.
    this.logger.log(`login code for ${user.id} by ${delivered.channel}: ${describeAttempts(delivered.attempts)}`);
    return { accepted: true, channel: delivered.channel, expiresInMinutes: settings.lifetimeMinutes };
  }

  /**
   * Exchange a code for tokens.
   *
   * The code is single-use and has a budget of guesses. A wrong guess spends one and says how many are
   * left; running out closes the code rather than leaving it open for the next attempt to keep trying.
   */
  async verifyLoginCode(email: string, code: string) {
    const settings = await this.settings.get('otp');
    const [user] = await this.db
      .select({ id: schema.users.id, role: schema.users.role, isActive: schema.users.isActive })
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = lower(${email})`);
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid code');

    const [row] = await this.db
      .select()
      .from(schema.loginCodes)
      .where(and(eq(schema.loginCodes.userId, user.id), isNull(schema.loginCodes.consumedAt)))
      .orderBy(sql`${schema.loginCodes.createdAt} desc`)
      .limit(1);
    if (!row || row.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException({ code: 'OTP_EXPIRED', message: 'That code has expired. Ask for a new one.' });
    }
    if (row.attempts >= settings.maxAttempts) {
      throw new UnauthorizedException({ code: 'OTP_TOO_MANY_ATTEMPTS', message: 'Too many wrong guesses. Ask for a new code.' });
    }

    const matches = row.codeHash === sha256(`${user.id}:${code}`);
    if (!matches) {
      const attempts = row.attempts + 1;
      await this.db.update(schema.loginCodes).set({ attempts }).where(eq(schema.loginCodes.id, row.id));
      const left = Math.max(0, settings.maxAttempts - attempts);
      throw new UnauthorizedException({ code: 'OTP_WRONG', message: `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`, attemptsLeft: left });
    }

    await this.db.update(schema.loginCodes).set({ consumedAt: new Date(), attempts: row.attempts + 1 }).where(eq(schema.loginCodes.id, row.id));
    return this.issueTokens(user.id, user.role, await this.defaultScope(user.id, user.role));
  }

  /**
   * A session, and the scope it belongs to.
   *
   * The access token names the brand the session is working in, and the branch when the person is a
   * branch staff member: a brand-scoped request is then answered from the token rather than from the
   * first brand somebody happens to find. The refresh row keeps the same pair, because a refresh that
   * minted a token with no scope would land the next request on nothing.
   */
  async issueTokens(
    userId: string,
    role: string,
    scope: { brandId?: string | null; branchId?: string | null } = {},
    db: Db = this.db,
  ) {
    // The epoch the token is issued under travels inside it: the guard compares it with the row on
    // every request, which is what makes a password change end the tokens issued before it.
    const [user] = await db
      .select({ sessionEpoch: schema.users.sessionEpoch })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    const accessToken = await this.jwt.signAsync(
      {
        sub: userId,
        role,
        ep: user?.sessionEpoch ?? 0,
        // Absent rather than null: a claim that is not there says this session has no brand, and a
        // reader cannot mistake it for a brand whose id failed to load.
        ...(scope.brandId ? { bid: scope.brandId } : {}),
        ...(scope.branchId ? { br: scope.branchId } : {}),
      },
      { expiresIn: this.cfg.JWT_ACCESS_TTL_SECONDS },
    );
    const refreshToken = randomToken();
    await db.insert(schema.refreshTokens).values({
      userId,
      brandId: scope.brandId ?? null,
      branchId: scope.branchId ?? null,
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + this.cfg.JWT_REFRESH_TTL_SECONDS * 1000),
    });
    return { accessToken, refreshToken, expiresIn: this.cfg.JWT_ACCESS_TTL_SECONDS };
  }

  /**
   * Move a session into another brand the person belongs to.
   *
   * The session is identified by its refresh token rather than by the access token: switching is what
   * a person does when the token in hand names the wrong brand, and demanding a valid token first
   * would make the switch unusable exactly then. Both tokens are rotated together, because a new
   * scope on the old refresh would send the next refresh back to the brand they just left.
   *
   * Membership is checked here, against this person and this brand, and the role comes from the
   * membership row rather than the token: a person who was demoted since signing in switches into
   * their current role, not the one their old token still claims.
   */
  async switchBrand(refreshToken: string, brandId: string, requestedBranchId?: string) {
    const tokenHash = sha256(refreshToken);
    const [row] = await this.db.select().from(schema.refreshTokens).where(eq(schema.refreshTokens.tokenHash, tokenHash));
    if (!row) this.refuseSwitch('no-row');
    if (row.expiresAt < new Date()) this.refuseSwitch('expired', row.userId);
    // The same grace the refresh path keeps, for the same reason. A client that has just rotated its
    // pair still holds the token it was holding, and the switch is the next call it makes; without
    // this the switch answers 401 to a valid session that refreshed a moment earlier, which every
    // client that maps 401 to "not a member" then shows as a membership refusal. Spent once and
    // allowed once: the grace is cleared here, so the same token cannot switch a second time.
    if (row.revokedAt) {
      const now = Date.now();
      if (!row.graceCipher || !row.graceUntil || row.graceUntil.getTime() < now) this.refuseSwitch('revoked', row.userId);
      if (!openWith(refreshToken, row.graceCipher)) this.refuseSwitch('grace-miss', row.userId);
      await this.db
        .update(schema.refreshTokens)
        .set({ graceCipher: null, graceUntil: null })
        .where(eq(schema.refreshTokens.id, row.id));
    }
    const [user] = await this.db.select().from(schema.users).where(eq(schema.users.id, row.userId));
    if (!user || !user.isActive) this.refuseSwitch('inactive-user', row.userId);
    // An influencer's data is invitation-scoped and an admin works across brands: neither has a brand
    // to switch into, and pretending otherwise would mint a claim their routes never read.
    if (user.role === 'INFLUENCER' || user.role === 'PLATFORM_ADMIN') {
      this.refuseSwitchForbidden('no-brand-role', user.id, 'This session has no brand to switch');
    }
    if (await this.organizationSuspended(user.id)) this.refuseSwitch('suspended-org', user.id);
    const [member] = await this.db
      .select()
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.userId, user.id), eq(schema.brandMembers.brandId, brandId)));
    if (!member) this.refuseSwitchForbidden('not-a-member', user.id);
    let branchId: string | null = null;
    if (member.role === 'BRANCH_STAFF') {
      const branches = await this.db
        .select({ branchId: schema.brandMemberBranches.branchId })
        .from(schema.brandMemberBranches)
        .where(eq(schema.brandMemberBranches.memberId, member.id));
      if (branches.length === 0) this.refuseSwitchForbidden('no-branch', user.id, 'No branch assigned');
      if (requestedBranchId) {
        // The branch is chosen from the ones this person is assigned to, never taken on the caller's word.
        if (!branches.some((row) => row.branchId === requestedBranchId)) {
          this.refuseSwitchForbidden('branch-not-assigned', user.id, 'Not assigned to this branch');
        }
        branchId = requestedBranchId;
      } else {
        // One branch is unambiguous. Several get no branch claim: guessing would put the next check-in in a
        // branch they did not choose, and the guard answers such a session with BRANCH_CHOICE_REQUIRED.
        branchId = branches.length === 1 ? branches[0].branchId : null;
      }
    } else if (requestedBranchId) {
      // Only branch staff work in one branch. A claim minted for anyone else would be one no route reads.
      this.refuseSwitchForbidden('branch-for-non-staff', user.id, 'This role has no branch to choose');
    }
    // The token that carried the old scope is spent here: two live refresh tokens for one person is
    // two sessions, and the one they left would keep working after they switched away from it.
    await this.db.update(schema.refreshTokens).set({ revokedAt: new Date() }).where(eq(schema.refreshTokens.id, row.id));
    return this.issueTokens(user.id, member.role, { brandId, branchId });
  }

  /**
   * A refused switch, said out loud.
   *
   * The 16 Dec outage took an hour and three lanes because a credential exchange failed repeatedly and
   * left no trace: the portal swallowed the outcome, its action collapsed 401 and 403 into one sentence,
   * and the API logged neither the request nor the refusal. Nothing here identifies the credential - no
   * token, no hash - only which check refused it and who the session belonged to.
   */
  private refuseSwitch(reason: string, userId?: string): never {
    this.logger.warn({ event: 'SWITCH_REFUSED', reason, userId: userId ?? null }, 'brand session switch refused');
    throw new UnauthorizedException('Invalid refresh token');
  }

  private refuseSwitchForbidden(reason: string, userId?: string, message = 'Not a member of this brand'): never {
    this.logger.warn({ event: 'SWITCH_REFUSED', reason, userId: userId ?? null }, 'brand session switch refused');
    throw new ForbiddenException(message);
  }

  /**
   * The scope a person signs in under without choosing: their only brand, when they have exactly one.
   *
   * A person in two brands gets no claim and picks one through the switch, because guessing would put
   * their next request in a brand they did not choose. An influencer and a platform admin are not
   * scoped to a brand at all, so they never get one.
   */
  private async defaultScope(
    userId: string,
    role: string,
    db: Db = this.db,
  ): Promise<{ brandId?: string | null; branchId?: string | null }> {
    if (role === 'INFLUENCER' || role === 'PLATFORM_ADMIN') return {};
    // The connection is passed in because the reset path reads this inside its own transaction, and a
    // query on a second connection there would wait on the first one forever.
    const memberships = await db
      .select({ id: schema.brandMembers.id, brandId: schema.brandMembers.brandId })
      .from(schema.brandMembers)
      .where(eq(schema.brandMembers.userId, userId));
    if (memberships.length !== 1) return {};
    const [membership] = memberships;
    // A branch staff member works in one branch, so the branch is part of the scope; a brand-level
    // member works across the brand and carries no branch at all.
    if (role !== 'BRANCH_STAFF') return { brandId: membership.brandId };
    const branches = await db
      .select({ branchId: schema.brandMemberBranches.branchId })
      .from(schema.brandMemberBranches)
      .where(eq(schema.brandMemberBranches.memberId, membership.id));
    return { brandId: membership.brandId, branchId: branches.length === 1 ? branches[0].branchId : null };
  }
}
