import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { ScrapingKeyPool, type KeyStatus } from '../social/key-pool.js';
import { PROVIDER_CREDENTIAL_KEY, ProviderCredentialKeyMissing, openScrapingSecret, providerSealingConfigured, sealScrapingSecret } from '../social/scraping-secret.js';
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
  /**
   * Optional, because the dialog says optional. A label that is supplied is stored exactly as typed - Arabic,
   * spaces and all - and a blank or missing one is generated from what the row actually is: the provider and
   * the last four characters of the key.
   */
  label: z.string().max(80).optional(),
  secret: z.string().trim().min(8).max(500),
  /**
   * The pool the account should serve, by name. Given, the write creates the pool when it does not exist and
   * adds the account to it: a screen that can add a key but not put it to work leaves the operator with a row
   * nobody reads, which is the state this card exists to end.
   */
  pool: z.string().trim().min(1).max(80).optional(),
  poolPurpose: z.string().trim().max(200).optional(),
  /** The plan's own name, as a person types it. Absent means nobody has named it. */
  plan: z.string().trim().max(80).nullable().optional(),
  /** What the plan bills in. Defaulted from the provider, because that is what each of them charges in. */
  quotaUnit: z.enum(['REQUESTS', 'COMPUTE_UNITS']).optional(),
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
  hourlyUsed: number | null;
  monthlyUsed: number | null;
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
    // The pools each account serves, in one read, so a list row can name them without a call per row.
    const memberships = await this.db
      .select({ accountId: schema.scrapingPoolAccounts.accountId, name: schema.scrapingPools.name })
      .from(schema.scrapingPoolAccounts)
      .innerJoin(schema.scrapingPools, eq(schema.scrapingPools.id, schema.scrapingPoolAccounts.poolId))
      .orderBy(schema.scrapingPools.name);
    const poolsByAccount = new Map<string, string[]>();
    for (const membership of memberships) {
      const list = poolsByAccount.get(membership.accountId) ?? [];
      list.push(membership.name);
      poolsByAccount.set(membership.accountId, list);
    }
    // The average day's consumption over the last week, from the calls the log already recorded. Null when
    // the account has never made a call: an average over no days is not zero.
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const { rows: dailyRows } = (await this.db.execute(sql`
      select scraping_account_id as "accountId", count(*)::int as calls
      from social_fetch_log
      where fetched_at >= ${weekAgo} and scraping_account_id is not null
      group by scraping_account_id
    `)) as unknown as { rows: { accountId: string; calls: number }[] };
    const avgByAccount = new Map(dailyRows.map((row) => [row.accountId, Math.round((row.calls / 7) * 10) / 10]));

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
          plan: row.plan,
          quotaUnit: row.quotaUnit,
          /** The pools this account serves, so a list row names them without a call per row. */
          poolNames: poolsByAccount.get(row.id) ?? [],
          /** Mean calls per day over the last seven days, or null when it has never been spent. */
          avgDailyCalls: avgByAccount.get(row.id) ?? null,
          enabled: row.enabled,
          hourlyCallCeiling: row.hourlyCallCeiling,
          monthlyCallCeiling: row.monthlyCallCeiling,
          // Null when no status row was read: a counter nobody read is not a zero, and the tile beside it
          // must be able to say so instead of showing a reading that was never taken.
          hourlyUsed: status?.hourlyUsed ?? null,
          monthlyUsed: status?.monthlyUsed ?? null,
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
    // Four characters, so the row can be told apart on a screen without the key ever being readable.
    const secretTail = secretTailOf(input.secret);
    const label = await this.resolveLabel(input.provider, input.label, secretTail);
    try {
      const [created] = await this.db
        .insert(schema.scrapingAccounts)
        .values({
          provider: input.provider,
          label,
          secretSealed,
          secretTail,
          enabled: input.enabled,
          plan: input.plan ?? null,
          quotaUnit: input.quotaUnit ?? (input.provider === 'apify' ? 'COMPUTE_UNITS' : 'REQUESTS'),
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
        throw new ConflictException(`an account labelled "${label}" already exists for ${input.provider}`);
      }
      throw error;
    }
  }

  /**
   * The label a row will carry.
   *
   * A label the operator typed is kept exactly as typed, because it is theirs and may be Arabic. A blank or
   * missing one is built from what the row is: the provider and the last four characters of the key, which is
   * what the row can actually be recognised by later. Two keys from one provider can end in the same four
   * characters, so a taken label takes the next free suffix rather than failing a write the screen said was
   * optional.
   */
  private async resolveLabel(provider: string, supplied: string | undefined, tail: string | null): Promise<string> {
    if (supplied !== undefined && supplied.trim().length > 0) return supplied;
    const base = tail ? `${provider} ${tail}` : `${provider} key`;
    const rows = await this.db
      .select({ label: schema.scrapingAccounts.label })
      .from(schema.scrapingAccounts)
      .where(eq(schema.scrapingAccounts.provider, provider));
    const taken = new Set(rows.map((row) => row.label));
    if (!taken.has(base)) return base;
    for (let suffix = 2; suffix <= 99; suffix += 1) {
      const candidate = `${base} (${suffix})`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base} (${taken.size + 1})`;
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

  /**
   * Ask the provider whether this account's key still works, without writing anything.
   *
   * The key is opened here and never leaves: the answer is a boolean and a sentence, and neither of them
   * contains the credential. A key that will not open is reported as that, because a rotated sealing key and
   * a revoked provider key are different jobs for whoever reads the screen.
   */
  async verify(id: string): Promise<{ ok: boolean; detail: string }> {
    const [row] = await this.db
      .select({ provider: schema.scrapingAccounts.provider, secretSealed: schema.scrapingAccounts.secretSealed })
      .from(schema.scrapingAccounts)
      .where(eq(schema.scrapingAccounts.id, id));
    if (!row) throw new NotFoundException('no scraping account with that id');
    let secret: string;
    try {
      secret = openScrapingSecret(row.secretSealed);
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
    const outcome = await verifyScrapingSecret(row.provider, secret);
    return outcome.ok
      ? { ok: true, detail: `the provider accepted this key${outcome.account ? ` for ${outcome.account}` : ''}` }
      : { ok: false, detail: outcome.detail };
  }

  /**
   * Remove an account.
   *
   * Refused while a pool still names it: an account that vanishes from under a pool leaves the pool looking
   * configured while it can no longer answer, and the person deleting it should see which pools to empty first.
   */
  async remove(id: string): Promise<{ id: string }> {
    const [existing] = await this.db
      .select({ id: schema.scrapingAccounts.id })
      .from(schema.scrapingAccounts)
      .where(eq(schema.scrapingAccounts.id, id));
    if (!existing) throw new NotFoundException('no scraping account with that id');
    const pools = await this.db
      .select({ name: schema.scrapingPools.name })
      .from(schema.scrapingPoolAccounts)
      .innerJoin(schema.scrapingPools, eq(schema.scrapingPools.id, schema.scrapingPoolAccounts.poolId))
      .where(eq(schema.scrapingPoolAccounts.accountId, id));
    if (pools.length > 0) {
      throw new ConflictException(`this account still serves ${pools.map((pool) => pool.name).join(', ')}; take it out of them first`);
    }
    await this.db.delete(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, id));
    return { id };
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
