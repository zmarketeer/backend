import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { ScrapingKeyPool, type KeyStatus } from '../social/key-pool.js';
import { PROVIDER_CREDENTIAL_KEY, ProviderCredentialKeyMissing, probeScrapingSecret, providerSealingConfigured, sealScrapingSecret, secretTailOf } from '../social/scraping-secret.js';
import { verifyScrapingSecret } from '../social/scraping-account-verifier.js';

/**
 * The scraping accounts, as the console manages them.
 *
 * A provider meters an account, and an owner may hold several at one provider: a second Apify plan for a
 * busy month, a RapidAPI subscription for a platform Apify does not cover. So an account is a row with a
 * provider column, and adding a provider is adding rows - never a code change.
 *
 * The credential is sealed on the way in and never leaves in the clear: no read returns it, no log line
 * carries it, and the only thing that ever opens one is the pool, at the moment it spends it.
 */

/** A provider's own name, lower case, as the adapter asks for it. */
const providerName = z.string().trim().toLowerCase().min(2).max(40).regex(/^[a-z0-9][a-z0-9._-]*$/, 'a provider is a short lower-case name');

export const createScrapingAccountSchema = z.object({
  provider: providerName,
  label: z.string().trim().min(1).max(80),
  secret: z.string().trim().min(8).max(500),
  enabled: z.boolean().default(true),
  // Null is a stated "this plan says nothing about it", which is different from leaving it out: the
  // dollar ceiling is the one that always applies, and these can only narrow it.
  hourlyCallCeiling: z.number().int().positive().max(1_000_000).nullable().optional(),
  monthlyCallCeiling: z.number().int().positive().max(10_000_000).nullable().optional(),
});

export const updateScrapingAccountSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    secret: z.string().trim().min(8).max(500),
    enabled: z.boolean(),
    hourlyCallCeiling: z.number().int().positive().max(1_000_000).nullable(),
    monthlyCallCeiling: z.number().int().positive().max(10_000_000).nullable(),
  })
  .partial();

export type CreateScrapingAccount = z.infer<typeof createScrapingAccountSchema>;
export type UpdateScrapingAccount = z.infer<typeof updateScrapingAccountSchema>;

export type ScrapingAccountRow = {
  id: string;
  provider: string;
  label: string;
  enabled: boolean;
  hourlyCallCeiling: number | null;
  monthlyCallCeiling: number | null;
  hourlyUsed: number;
  monthlyUsed: number;
  lastUsedAt: Date | null;
  lastOkAt: Date | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  cooldown: { until: Date; reason: string | null; detail: string | null } | null;
  /**
   * The last four characters of the credential, or null when the row predates the column.
   *
   * This is the only part of a secret any read returns, and it is stored rather than derived: a screen never
   * opens a credential to draw itself.
   */
  secretTail: string | null;
  /** What the console draws: `rapidapi_***8a9f`. Null when there is no tail to draw. */
  secretMasked: string | null;
  /**
   * Why the tail is what it is, in one field, because a blank cell is not an answer:
   * - RECORDED: the tail is there and the sealed credential opens with the configured key.
   * - NOT_RECORDED: the row was written before the tail existed and the credential opens. Rotating the secret
   *   records one.
   * - UNREADABLE: the credential does not open with the configured key - a restored backup, or a rotated key.
   *   The tail, if any, is stale and is not drawn.
   * - NOT_VERIFIED: no sealing key is configured, so nothing about the credential can be checked.
   */
  secretTailState: SecretTailState;
  readable: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * The four states a credential's tail can be in. They are separate because they have separate fixes: one is
 * normal, one is "rotate the secret and you get a tail", one is "this database is holding a credential the
 * configured key does not open", and one is "there is no key configured to check with".
 */
export type SecretTailState = 'RECORDED' | 'NOT_RECORDED' | 'UNREADABLE' | 'NOT_VERIFIED';

/** What a screen draws for a key: the provider's own name, then the last four characters. */
export function maskSecret(provider: string, tail: string | null): string | null {
  return tail === null ? null : `${provider}_***${tail}`;
}

export type ScrapingAccountsView = {  /** Whether the sealing key exists. The one failure mode where the accounts exist and cannot be used. */
  sealingKeyPresent: boolean;
  /** Named on the screen when it is false, so an empty or unreadable list explains itself. */
  sealingKeyName: string;
  accounts: ScrapingAccountRow[];
};

@Injectable()
export class ScrapingAccountsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly pool: ScrapingKeyPool,
  ) {}

  async list(): Promise<ScrapingAccountsView> {
    const rows = await this.db
      .select()
      .from(schema.scrapingAccounts)
      .orderBy(schema.scrapingAccounts.provider, schema.scrapingAccounts.label);
    const statuses = new Map<string, KeyStatus>();
    for (const provider of [...new Set(rows.map((row) => row.provider))]) {
      for (const status of await this.pool.status(provider)) statuses.set(status.id, status);
    }
    return {
      sealingKeyPresent: providerSealingConfigured(),
      sealingKeyName: PROVIDER_CREDENTIAL_KEY,
      accounts: rows.map((row) => {
        const status = statuses.get(row.id);
        return {
          id: row.id,
          provider: row.provider,
          label: row.label,
          enabled: row.enabled,
          hourlyCallCeiling: row.hourlyCallCeiling,
          monthlyCallCeiling: row.monthlyCallCeiling,
          hourlyUsed: status?.hourlyUsed ?? 0,
          monthlyUsed: status?.monthlyUsed ?? 0,
          lastUsedAt: row.lastUsedAt,
          lastOkAt: row.lastOkAt,
          consecutiveFailures: row.consecutiveFailures,
          lastErrorCode: row.lastErrorCode,
          cooldown: status?.restingUntil
            ? { until: status.restingUntil, reason: status.restReason, detail: status.restDetail }
            : null,
          ...describeTail(row),
          readable: status?.readable ?? providerSealingConfigured(),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      }),
    };
  }

  async create(input: CreateScrapingAccount, actorUserId: string | null): Promise<{ id: string }> {
    // Configuration is answered before the network: with no sealing key there is nothing this can save,
    // and saying so is more useful than a provider's answer about a key that could never be stored.
    if (!providerSealingConfigured()) {
      throw new BadRequestException(`${PROVIDER_CREDENTIAL_KEY} is not set, so a scraping account's credential cannot be sealed`);
    }
    // Then the key is checked against the provider: a dead key that reaches the table looking healthy is
    // handed out by the pool and discovered as a sweep that read nothing.
    const verified = await verifyScrapingSecret(input.provider, input.secret);
    if (!verified.ok) throw new BadRequestException(verified.detail);
    const secretSealed = this.seal(input.secret);
    try {
      const [created] = await this.db
        .insert(schema.scrapingAccounts)
        .values({
          provider: input.provider,
          label: input.label,
          secretSealed,
          secretTail: secretTailOf(input.secret),
          enabled: input.enabled,
          hourlyCallCeiling: input.hourlyCallCeiling ?? null,
          monthlyCallCeiling: input.monthlyCallCeiling ?? null,
          createdBy: actorUserId,
        })
        .returning({ id: schema.scrapingAccounts.id });
      return { id: created.id };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(`an account labelled "${input.label}" already exists for ${input.provider}`);
      }
      throw error;
    }
  }

  async update(id: string, input: UpdateScrapingAccount): Promise<{ id: string }> {
    const [existing] = await this.db
      .select({ id: schema.scrapingAccounts.id, provider: schema.scrapingAccounts.provider })
      .from(schema.scrapingAccounts)
      .where(eq(schema.scrapingAccounts.id, id));
    if (!existing) throw new NotFoundException('no scraping account with that id');
    const values: Partial<typeof schema.scrapingAccounts.$inferInsert> = { updatedAt: new Date() };
    if (input.label !== undefined) values.label = input.label;
    if (input.enabled !== undefined) values.enabled = input.enabled;
    if (input.hourlyCallCeiling !== undefined) values.hourlyCallCeiling = input.hourlyCallCeiling;
    if (input.monthlyCallCeiling !== undefined) values.monthlyCallCeiling = input.monthlyCallCeiling;
    if (input.secret !== undefined) {
      values.secretSealed = this.seal(input.secret);
      // Rotating a secret rewrites the tail with it: a stale tail is a screen that names the wrong key.
      values.secretTail = secretTailOf(input.secret);
    }
    try {
      await this.db.update(schema.scrapingAccounts).set(values).where(eq(schema.scrapingAccounts.id, id));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(`an account labelled "${input.label}" already exists for ${existing.provider}`);
      }
      throw error;
    }
    return { id };
  }

  /**
   * Sealing fails at the moment of use, not at boot, and says which configuration is missing. The key is
   * not a boot requirement on purpose: a missing key must cost this screen and the metered reads, never
   * the whole platform.
   */
  private seal(secret: string): string {
    try {
      return sealScrapingSecret(secret);
    } catch (error) {
      if (error instanceof ProviderCredentialKeyMissing) throw new BadRequestException(error.message);
      throw error;
    }
  }
}

/**
 * The tail a screen may draw, and the state that explains it.
 *
 * A tail is drawn only when the credential actually opens with the configured key. A tail left over from a row
 * whose sealed value no longer opens would name a key nobody can spend, and that is worse than a blank: the
 * operator would rotate the key they can see and leave the broken row in place.
 */
function describeTail(row: { provider: string; secretSealed: string; secretTail: string | null }): {
  secretTail: string | null;
  secretMasked: string | null;
  secretTailState: SecretTailState;
} {
  const probe = probeScrapingSecret(row.secretSealed);
  if (probe === 'KEY_MISSING') return { secretTail: null, secretMasked: null, secretTailState: 'NOT_VERIFIED' };
  if (probe === 'DOES_NOT_OPEN') return { secretTail: null, secretMasked: null, secretTailState: 'UNREADABLE' };
  if (row.secretTail === null) return { secretTail: null, secretMasked: null, secretTailState: 'NOT_RECORDED' };
  return { secretTail: row.secretTail, secretMasked: maskSecret(row.provider, row.secretTail), secretTailState: 'RECORDED' };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}
