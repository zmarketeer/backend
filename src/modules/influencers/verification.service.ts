import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { SettingsService } from '../platform/settings.service.js';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../platform/audit.service.js';
import { DB, schema, type Db } from '../../db/db.js';

/**
 * How long she waits after a refusal before she may ask again. Days rather than hours: the queue is a
 * person's work, and a re-request the same afternoon turns the queue into a loop nobody can clear. The
 * number lives here, in one place, and travels to the app so it can say when she may ask again instead
 * of leaving her with a button that refuses.
 */
/** The default lives in the settings schema now; this is the number a fresh deployment starts at. */
export const VERIFICATION_COOLDOWN_DAYS = 7;

export const verificationRequestSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  note: z.string().nullable(),
  requestedAt: z.coerce.date(),
  decidedAt: z.coerce.date().nullable(),
  /** Why it was refused. She is told why, so this is on the read and not only on the decision. */
  decisionReason: z.string().nullable(),
});

export const myVerificationSchema = z.object({
  /** The badge. It stays the only truth for the badge. */
  isVerified: z.boolean(),
  canRequest: z.boolean(),
  /** Days she waits after a refusal, so the app phrases the wait without inventing a number. */
  cooldownDays: z.number().int(),
  /** Set only while the wait is running: when she may ask again. Null otherwise. */
  cooldownEndsAt: z.coerce.date().nullable(),
  /** The newest request, or null when she has never asked. */
  request: verificationRequestSchema.nullable(),
});

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class VerificationService {
  constructor(@Inject(DB) private readonly db: Db, private readonly settings: SettingsService) {}

  /** Her profile, which the request hangs off. A user with no profile has nothing to verify. */
  private async profileOf(userId: string) {
    const [profile] = await this.db
      .select({ id: schema.influencers.id, isVerified: schema.influencers.isVerified })
      .from(schema.influencers)
      .where(eq(schema.influencers.userId, userId));
    if (!profile) throw new NotFoundException('Influencer profile not found');
    return profile;
  }

  private async latestFor(influencerId: string) {
    const [latest] = await this.db
      .select()
      .from(schema.verificationRequests)
      .where(eq(schema.verificationRequests.influencerId, influencerId))
      .orderBy(desc(schema.verificationRequests.requestedAt), desc(schema.verificationRequests.id))
      .limit(1);
    return latest ?? null;
  }

  /** When the wait after a refusal ends, or null when there is no wait running. */
  private async cooldownEndsAt(latest: { status: string; decidedAt: Date | null } | null): Promise<Date | null> {
    if (!latest || latest.status !== 'REJECTED' || !latest.decidedAt) return null;
    const { verificationCooldownDays } = await this.settings.get('influencers');
    const ends = new Date(latest.decidedAt.getTime() + verificationCooldownDays * DAY_MS);
    return ends.getTime() > Date.now() ? ends : null;
  }

  async mine(userId: string) {
    const profile = await this.profileOf(userId);
    const latest = await this.latestFor(profile.id);
    const cooldownEndsAt = await this.cooldownEndsAt(latest);
    return {
      isVerified: profile.isVerified,
      // True again after a refusal, once the wait has passed; never true while a request is open.
      canRequest: latest === null || (latest.status === 'REJECTED' && cooldownEndsAt === null),
      cooldownDays: (await this.settings.get('influencers')).verificationCooldownDays,
      cooldownEndsAt,
      request: latest
        ? {
            id: latest.id,
            status: latest.status,
            note: latest.note,
            requestedAt: latest.requestedAt,
            decidedAt: latest.decidedAt,
            decisionReason: latest.decisionReason,
          }
        : null,
    };
  }

  async request(userId: string, note?: string) {
    const profile = await this.profileOf(userId);
    const latest = await this.latestFor(profile.id);
    if (latest?.status === 'PENDING') {
      throw new ConflictException({ code: 'VERIFICATION_REQUEST_OPEN', message: 'A verification request is already open' });
    }
    const cooldownEndsAt = await this.cooldownEndsAt(latest);
    if (cooldownEndsAt) {
      throw new ConflictException({
        code: 'VERIFICATION_COOLDOWN',
        message: 'A new request may be made after the wait that follows a refusal',
        cooldownEndsAt,
        cooldownDays: (await this.settings.get('influencers')).verificationCooldownDays,
      });
    }
    const [created] = await this.db
      .insert(schema.verificationRequests)
      .values({ influencerId: profile.id, note: note ?? null })
      // The partial unique index `verification_requests_open_uq` allows one PENDING row per influencer.
      // Two requests that pass the check above at the same moment both reach this insert, and the loser
      // used to surface the raw 23505 as a 500. Doing nothing on conflict turns that into no row, which
      // is the same answer the check gives: a request is already open.
      .onConflictDoNothing()
      .returning();
    if (!created) {
      throw new ConflictException({ code: 'VERIFICATION_REQUEST_OPEN', message: 'A verification request is already open' });
    }
    return { id: created.id, status: created.status, requestedAt: created.requestedAt };
  }

  /** The admin queue: requests that are actually pending, newest first. */
  /**
   * What the reviewer's panel can honestly say about one request.
   *
   * The panel draws 86/100 and التقييم العام as the first thing, and there is no agreed formula: nobody has
   * decided what the score measures or how the parts weigh against each other. A number invented here would be
   * authoritative and arbitrary at once, which is worse than a blank, so `score` and `scoredAt` answer null and
   * the envelope carries the measurements that do exist. Whoever decides the weighting fills them in; until
   * then the panel can say "no score" and still answer why, which is the question a reviewer actually asks.
   *
   * Every component is a count taken from rows, not an opinion: the accounts she has and whether each was
   * checked, the platforms those cover, the audience she claims, and how much of her own profile she filled in.
   */
  async score(requestId: string) {
    const [request] = await this.db
      .select({ id: schema.verificationRequests.id, influencerId: schema.verificationRequests.influencerId })
      .from(schema.verificationRequests)
      .where(eq(schema.verificationRequests.id, requestId));
    if (!request) throw new NotFoundException('Verification request not found');

    const [profile] = await this.db.select().from(schema.influencers).where(eq(schema.influencers.id, request.influencerId));
    const accounts = await this.db
      .select({ platform: schema.influencerAccounts.platform, status: schema.influencerAccounts.status, followers: schema.influencerAccounts.followers })
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.influencerId, request.influencerId));

    const verified = accounts.filter((account) => account.status === 'VERIFIED');
    // The profile facts a reviewer checks by eye, counted rather than judged: five fields, and how many of
    // them she filled. Null would be a second way of saying zero, so this one is a count.
    const profileFields = [
      profile?.displayName,
      profile?.bio,
      profile?.countryCode,
      profile?.city,
      profile && Array.isArray(profile.categories) && profile.categories.length > 0 ? profile.categories : null,
    ].filter((value) => value !== null && value !== undefined && value !== '').length;

    return {
      // Deliberately null: the weighting is not decided. See the note above; do not fill this with a guess.
      score: null as number | null,
      components: {
        accountsTotal: accounts.length,
        accountsVerified: verified.length,
        accountsUnverified: accounts.length - verified.length,
        platformsVerified: new Set(verified.map((account) => account.platform)).size,
        followersVerified: verified.reduce((sum, account) => sum + (account.followers ?? 0), 0),
        profileFieldsFilled: profileFields,
        profileFieldsTotal: 5,
      },
      scoredAt: null as string | null,
    };
  }

  async queue(status: 'PENDING' | 'APPROVED' | 'REJECTED', page: number, pageSize: number) {
    const where = eq(schema.verificationRequests.status, status);
    const items = await this.db
      .select({
        id: schema.verificationRequests.id,
        influencerId: schema.verificationRequests.influencerId,
        displayName: schema.influencers.displayName,
        countryCode: schema.influencers.countryCode,
        // The distinct platforms she has an account on, as a subquery so the queue stays one statement.
        platforms: sql<string[]>`(select coalesce(array_agg(distinct a.platform::text), '{}')
          from ${schema.influencerAccounts} a where a.influencer_id = ${schema.influencers.id})`,
        note: schema.verificationRequests.note,
        status: schema.verificationRequests.status,
        requestedAt: schema.verificationRequests.requestedAt,
        decidedAt: schema.verificationRequests.decidedAt,
        decisionReason: schema.verificationRequests.decisionReason,
        decidedByName: schema.users.fullName,
        isVerified: schema.influencers.isVerified,
      })
      .from(schema.verificationRequests)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.verificationRequests.influencerId))
      .leftJoin(schema.users, eq(schema.users.id, schema.verificationRequests.decidedByUserId))
      .where(where)
      .orderBy(desc(schema.verificationRequests.requestedAt), desc(schema.verificationRequests.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [{ total }] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.verificationRequests)
      .where(where);
    return { items, total, page, pageSize };
  }

  /**
   * Approve or refuse one request, and the badge with it. A repeat in the same direction answers with
   * the state that is already there rather than an error: a double-click on approve is not a failure,
   * and the console would draw it as one. A decision that contradicts the one already taken is a real
   * conflict and says so.
   */
  async decide(requestId: string, adminUserId: string, decision: 'APPROVED' | 'REJECTED', reason?: string) {
    return this.db.transaction(async (tx) => {
      const [request] = await tx.select().from(schema.verificationRequests).where(eq(schema.verificationRequests.id, requestId));
      if (!request) throw new NotFoundException('Verification request not found');

      if (request.status === decision) {
        return {
          id: request.id,
          status: request.status,
          decidedAt: request.decidedAt,
          decisionReason: request.decisionReason,
          isVerified: decision === 'APPROVED',
        };
      }
      if (request.status !== 'PENDING') {
        throw new ConflictException({
          code: 'VERIFICATION_ALREADY_DECIDED',
          message: 'This request was already decided the other way',
        });
      }

      const decidedAt = new Date();
      const [updated] = await tx
        .update(schema.verificationRequests)
        .set({ status: decision, decidedAt, decidedByUserId: adminUserId, decisionReason: decision === 'REJECTED' ? (reason ?? null) : null })
        .where(and(eq(schema.verificationRequests.id, requestId), eq(schema.verificationRequests.status, 'PENDING')))
        .returning();
      if (!updated) throw new ConflictException({ code: 'VERIFICATION_ALREADY_DECIDED', message: 'This request was already decided' });

      // The badge follows the approval and nothing else. A refusal leaves it exactly as it was, so a
      // verified profile that asks again and is refused does not lose its badge.
      if (decision === 'APPROVED') {
        await tx.update(schema.influencers).set({ isVerified: true }).where(eq(schema.influencers.id, request.influencerId));
      }

      // The audit row is the record of the decision, written in the same transaction as the decision.
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: decision === 'APPROVED' ? 'VERIFICATION_APPROVED' : 'VERIFICATION_REJECTED',
        subjectKind: 'VERIFICATION_REQUEST',
        subjectId: request.id,
        from: { status: request.status },
        to: { status: decision },
        metadata: { influencerId: request.influencerId, reason: decision === 'REJECTED' ? (reason ?? null) : null },
      });

      return {
        id: updated.id,
        status: updated.status,
        decidedAt: updated.decidedAt,
        decisionReason: updated.decisionReason,
        isVerified: decision === 'APPROVED',
      };
    });
  }
}
