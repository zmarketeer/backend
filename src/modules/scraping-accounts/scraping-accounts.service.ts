import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { ScrapingKeyPool, type KeyStatus } from '../social/key-pool.js';
import { PROVIDER_CREDENTIAL_KEY, ProviderCredentialKeyMissing, providerSealingConfigured, sealScrapingSecret } from '../social/scraping-secret.js';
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
  /**
   * The pool the account should serve, by name. Given, the write creates the pool when it does not exist and
   * adds the account to it: a screen that can add a key but not put it to work leaves the operator with a row
   * nobody reads, which is the state this card exists to end.
   */
  pool: z.string().trim().min(1).max(80).optional(),
  poolPurpose: z.string().trim().max(200).optional(),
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
  readable: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type ScrapingAccountsView = {
  /** Whether the sealing key exists. The one failure mode where the accounts exist and cannot be used. */
  sealingKeyPresent: boolean;
  /** Named on the screen when it is false, so an empty or unreadable list explains itself. */
  sealingKeyName: string;
  accounts: ScrapingAccountRow[];
};

/**
 * The four characters a screen may show, and the whole of what it may show.
 *
 * A tail is only useful when the secret is long enough that four characters cannot stand in for it; a short
 * secret gets no tail at all rather than a tail that is most of it.
 */
export function secretTailOf(secret: string): string | null {
  const trimmed = secret.trim();
  return trimmed.length >= 12 ? trimmed.slice(-4) : null;
}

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
          // The masked tail and nothing else: the sealed value never leaves the row.
          secretTail: row.secretTail,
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
          // Four characters, so the row can be told apart on a screen without the key ever being readable.
          secretTail: secretTailOf(input.secret),
          enabled: input.enabled,
          hourlyCallCeiling: input.hourlyCallCeiling ?? null,
          monthlyCallCeiling: input.monthlyCallCeiling ?? null,
          createdBy: actorUserId,
        })
        .returning({ id: schema.scrapingAccounts.id });
      // The pool comes after the account, in the same call, because a pool that names an account which does
      // not exist is a row with a broken reference, and an account in no pool is a key nothing spends.
      if (input.pool) await this.attachToPool(created.id, input);
      return { id: created.id };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(`an account labelled "${input.label}" already exists for ${input.provider}`);
      }
      throw error;
    }
  }

  /**
   * Put an account into the pool it is meant to serve, creating the pool when it is new.
   *
   * The pool is bound to the account's provider, because a call is shaped by the provider: a pool that mixed
   * two would hand a job to a host that cannot answer it. Priority is the default, so a pool with several
   * accounts rotates rather than pinning one.
   */
  private async attachToPool(accountId: string, input: CreateScrapingAccount) {
    const name = input.pool!.trim();
    const [existing] = await this.db
      .select({ id: schema.scrapingPools.id, provider: schema.scrapingPools.provider })
      .from(schema.scrapingPools)
      .where(eq(schema.scrapingPools.name, name));
    if (existing && existing.provider !== input.provider) {
      throw new BadRequestException(`pool "${name}" belongs to ${existing.provider}, not ${input.provider}`);
    }
    const poolId =
      existing?.id ??
      (
        await this.db
          .insert(schema.scrapingPools)
          .values({ name, provider: input.provider, purpose: input.poolPurpose ?? null })
          .returning({ id: schema.scrapingPools.id })
      )[0]!.id;
    await this.db
      .insert(schema.scrapingPoolAccounts)
      .values({ poolId, accountId, priority: 100, enabled: true })
      .onConflictDoNothing();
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

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}
