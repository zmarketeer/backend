import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { ProviderCredentialKeyMissing, openScrapingSecret, providerSealingConfigured } from './scraping-secret.js';
import { spentFromLimits, type ProviderLimits } from './provider-headers.js';
import type { Capability } from './capabilities.js';

/**
 * The pool of scraping accounts, and the two ceilings each one carries.
 *
 * A platform that publishes its own API is read with the influencer's grant and needs none of this.
 * The platforms that publish nothing readable are read through a provider that meters an account by the
 * hour and by the month, and one account is one plan: the ceilings belong to the plan, not to this
 * product, which is why they travel with the account instead of being guessed here.
 *
 * The pool is keyed by provider, never by platform. Two platforms that ride the same provider draw on
 * the same allowance, so a new platform adds an adapter and nothing else - not a second account, not a
 * second pool, not a second quota to keep in step.
 *
 * The accounts live in `scraping_accounts` and are managed from the console. Until that table has a row
 * for a provider, the pool falls back to the `SOCIAL_SCRAPER_KEYS` configuration it has always read, so
 * the collectors keep working through the transition; the fallback is reported once and is removed with
 * the migration that fills the table.
 */

/** How long an account rests after a 429 that carried no Retry-After. */
export const DEFAULT_COOLDOWN_SECONDS = 60;

/** How long an account rests after the provider rejected its credential outright. */
export const AUTH_COOLDOWN_SECONDS = 60 * 60;

/** How long an account rests after failing this many times in a row without a success between. */
export const REPEATED_FAILURE_COOLDOWN_SECONDS = 15 * 60;
export const REPEATED_FAILURE_THRESHOLD = 5;

/** A row id, as opposed to a legacy configuration key's own id. Only rows can be updated by id. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Usage rows older than this are pruned: the monthly window is the longest one that is read. */
const USAGE_RETENTION_DAYS = 40;

const keySchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  secret: z.string().min(1),
  // The plan's ceilings. Both are required in configuration: a key with an unknown ceiling is a key
  // that can overspend. A row in the database may state neither, because there the money ceiling is the
  // one that always applies and these only narrow it.
  hourlyLimit: z.number().int().positive(),
  monthlyLimit: z.number().int().positive(),
});

export type PoolKey = {
  id: string;
  provider: string;
  label?: string;
  secret: string;
  /** Null means the plan states no ceiling of this kind. Never zero: zero would read as "spent". */
  hourlyLimit: number | null;
  monthlyLimit: number | null;
  /** Lower runs first among accounts that are equally idle. Absent means the default order. */
  priority?: number;
  /** When this account last answered a lease. The pool's order is oldest-first, so null runs first. */
  lastUsedAt?: Date | null;
  /**
   * What this subscription can actually answer. Null or absent means it has not declared, and is asked for
   * anything - the truth about every account that existed before the column did. An array is a promise:
   * the pool will not send it a request it has said it cannot answer.
   */
  capabilities?: Capability[] | null;
};

/** A key as the caller sees it: the secret, and nothing about whose plan it is. */
export type LeasedKey = { id: string; provider: string; secret: string };

/**
 * How a reserved call ended, as the caller can honestly tell it.
 *
 * The distinction that matters is between a failure the provider certainly did not count and one where
 * nobody can know. `unspent` gives the reservation back; `unknown` keeps it. Collapsing the two would
 * either over-spend a plan or block a pool that is working fine.
 */
export type CallOutcome =
  /** The provider answered: the request was spent, and its own numbers are the truth about the meter. */
  | { kind: 'consumed'; limits?: ProviderLimits | null }
  /** The request never reached the provider's meter: a 5xx before any body, a refused connection, a timeout before the response. */
  | { kind: 'unspent'; code: string }
  /** The request may or may not have been counted: a connection that dropped after it was sent. */
  | { kind: 'unknown'; code: string }
  | { kind: 'rate_limited'; retryAfterSeconds?: number | null; code?: string }
  | { kind: 'refused'; code: string };

export type AcquireResult =
  | { ok: true; key: LeasedKey }
  | { ok: false; code: 'NO_KEY_CONFIGURED' | 'NO_KEY_AVAILABLE' | 'KEY_UNREADABLE'; detail: string };

export type KeyStatus = {
  id: string;
  label?: string;
  enabled: boolean;
  hourlyUsed: number;
  hourlyLimit: number | null;
  monthlyUsed: number;
  monthlyLimit: number | null;
  restingUntil: Date | null;
  restReason: string | null;
  restDetail: string | null;
  lastUsedAt: Date | null;
  lastOkAt: Date | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  /** False when the row exists but its credential cannot be opened: the sealing key is missing or changed. */
  readable: boolean;
};

/**
 * Reads the legacy pool from configuration.
 *
 * This is what the deployment used before the accounts had a table, and it stays only as the bridge
 * while `scraping_accounts` is empty. The secret lives here and nowhere else: it is never logged, never
 * stored, and never returned by the status read a screen uses. An entry that does not parse is named by
 * its position and its id - never by its secret - and dropped, because a half-read key is worse than a
 * missing one.
 */
export function loadKeyPool(raw: string | undefined = process.env.SOCIAL_SCRAPER_KEYS): {
  keys: PoolKey[];
  rejected: string[];
} {
  if (!raw || raw.trim() === '') return { keys: [], rejected: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { keys: [], rejected: ['SOCIAL_SCRAPER_KEYS is not JSON'] };
  }
  if (!Array.isArray(parsed)) return { keys: [], rejected: ['SOCIAL_SCRAPER_KEYS is not a list of keys'] };
  const keys: PoolKey[] = [];
  const rejected: string[] = [];
  parsed.forEach((entry, index) => {
    const result = keySchema.safeParse(entry);
    if (!result.success) {
      const id = (entry as { id?: unknown } | null)?.id;
      rejected.push(`entry ${index}${typeof id === 'string' ? ` (${id})` : ''}: ${result.error.issues[0]?.message ?? 'invalid'}`);
      return;
    }
    if (keys.some((key) => key.id === result.data.id)) {
      rejected.push(`entry ${index} (${result.data.id}): duplicate key id`);
      return;
    }
    keys.push({ ...result.data, priority: 100, lastUsedAt: null });
  });
  return { keys, rejected };
}

/**
 * Whether a subscription has said it can answer this capability.
 *
 * Undeclared is not the same as empty: a subscription with no declared set is asked for anything, because
 * that is the truth about the rows that existed before the column, and inventing a capability set for them
 * would silently stop the pool using accounts that work.
 */
export function canFill(key: PoolKey, capability: Capability): boolean {
  const declared = key.capabilities;
  if (!declared || declared.length === 0) return true;
  return declared.includes(capability);
}

/** The hour a reading counts against, in UTC: the provider's own windows are not ours to assume. */
export function hourWindow(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
}

export function monthWindow(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

@Injectable()
export class ScrapingKeyPool {
  private readonly logger = new Logger(ScrapingKeyPool.name);
  /** Accounts handed in by a test. When set, the database and the configuration are both out of the picture. */
  private readonly fixed: PoolKey[] | null;
  private legacyWarned = false;

  // The second parameter exists so a test can hand the pool its own accounts and ceilings without
  // touching the environment or writing rows. Nest passes undefined and the pool reads its sources.
  constructor(@Inject(DB) private readonly db: Db, @Optional() keys?: PoolKey[]) {
    this.fixed = keys ?? null;
    if (keys) return;
    for (const rejection of loadKeyPool().rejected) this.logger.warn(`scraper key ignored: ${rejection}`);
  }

  /** The accounts this pool would spend from, and where they came from. */
  private async accounts(provider: string): Promise<
    { ok: true; accounts: PoolKey[]; source: 'test' | 'database' | 'configuration' } | { ok: false; code: 'KEY_UNREADABLE'; detail: string }
  > {
    if (this.fixed) return { ok: true, accounts: this.fixed.filter((key) => key.provider === provider), source: 'test' };
    const rows = await this.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.provider, provider));
    if (rows.length === 0) {
      // The bridge: no account row yet, so the configuration the deployment has always read answers. It
      // is named once in the log so nobody has to guess which source a lease came from.
      if (!this.legacyWarned) {
        this.logger.warn('scraping accounts: reading the legacy SOCIAL_SCRAPER_KEYS configuration because scraping_accounts has no row for this provider');
        this.legacyWarned = true;
      }
      return { ok: true, accounts: loadKeyPool().keys.filter((key) => key.provider === provider), source: 'configuration' };
    }
    const accounts: PoolKey[] = [];
    try {
      for (const row of rows) {
        accounts.push({
          id: row.id,
          provider: row.provider,
          label: row.label,
          secret: openScrapingSecret(row.secretSealed),
          hourlyLimit: row.hourlyCallCeiling,
          monthlyLimit: row.monthlyCallCeiling,
          lastUsedAt: row.lastUsedAt,
          capabilities: (row.capabilities as Capability[] | null) ?? null,
        });
      }
    } catch (error) {
      // The rows exist and cannot be read: a missing or rotated sealing key. Saying so is the whole
      // difference between "there is no account" and "there are accounts nobody can open".
      const detail = error instanceof ProviderCredentialKeyMissing || error instanceof Error ? error.message : String(error);
      return { ok: false, code: 'KEY_UNREADABLE', detail };
    }
    return { ok: true, accounts, source: 'database' };
  }

  async providers(): Promise<string[]> {
    if (this.fixed) return [...new Set(this.fixed.map((key) => key.provider))].sort();
    const rows = await this.db.selectDistinct({ provider: schema.scrapingAccounts.provider }).from(schema.scrapingAccounts);
    const fromRows = rows.map((row) => row.provider);
    const fromConfig = loadKeyPool().keys.map((key) => key.provider);
    return [...new Set([...fromRows, ...fromConfig])].sort();
  }

  async configured(provider: string): Promise<boolean> {
    const resolved = await this.accounts(provider);
    return resolved.ok && resolved.accounts.some((key) => key.secret.length > 0);
  }

  /**
   * One account with room on its ceilings and no rest in force, or a named reason there is none.
   *
   * The order is least-recently-used first, then priority, then id: an account that has never been used
   * runs before one that answered a minute ago, so a pool of several accounts is actually several and a
   * dying one is noticed because it stops appearing in the order rather than because someone read a log.
   * Priority is the tie-break for a deployment that wants a deliberate order anyway.
   *
   * The decision itself is the increment: one statement that adds to both windows only if both are still
   * under their ceiling, so two collectors asking at the same instant cannot both take the last unit of
   * a quota.
   */
  async acquire(provider: string, now = new Date()): Promise<AcquireResult> {
    return this.acquireFor(provider, null, now);
  }

  /**
   * One account that can answer this capability, with room on its ceilings and no rest in force.
   *
   * The capability is a filter, not a preference: an account that has declared it cannot answer engagement
   * is not a worse candidate for an engagement request, it is not a candidate. That distinction is what
   * stops a free tier being spent on calls whose answers are thrown away - and it is a filter on the row
   * rather than a rule in the caller, so a second provider or a second host changes nothing here.
   */
  async acquireFor(provider: string, capability: Capability | null, now = new Date()): Promise<AcquireResult> {
    const resolved = await this.accounts(provider);
    if (!resolved.ok) return resolved;
    const keys = resolved.accounts.filter(
      (key) => key.secret.length > 0 && (capability === null || canFill(key, capability)),
    );
    if (keys.length === 0) {
      const all = resolved.accounts.filter((key) => key.secret.length > 0);
      // Two different emptinesses: no account at all, and accounts that all said they cannot answer this.
      if (all.length > 0 && capability !== null) {
        return {
          ok: false,
          code: 'NO_KEY_AVAILABLE',
          detail: `None of the ${all.length} scraping accounts for ${provider} can fill ${capability}`,
        };
      }
      return {
        ok: false,
        code: 'NO_KEY_CONFIGURED',
        detail: `No scraping account is configured for ${provider}, so nothing can be read through it`,
      };
    }
    const hourStart = hourWindow(now);
    const monthStart = monthWindow(now);
    const { rows: restRows } = (await this.db.execute(sql`
      select key_id as "keyId", until from social_key_cooldowns where until > ${now}
    `)) as unknown as { rows: { keyId: string; until: Date | string }[] };
    const restingUntil = new Map(restRows.map((row) => [row.keyId, new Date(row.until)]));

    const ordered = [...keys].sort((a, b) => {
      const aUsed = a.lastUsedAt ? a.lastUsedAt.getTime() : 0;
      const bUsed = b.lastUsedAt ? b.lastUsedAt.getTime() : 0;
      if (aUsed !== bUsed) return aUsed - bUsed;
      const aPriority = a.priority ?? 100;
      const bPriority = b.priority ?? 100;
      if (aPriority !== bPriority) return aPriority - bPriority;
      return a.id.localeCompare(b.id);
    });
    let atCeiling = 0;
    let resting = 0;
    for (const key of ordered) {
      const until = restingUntil.get(key.id);
      if (until) {
        resting += 1;
        continue;
      }
      if (await this.takeSlot(key, hourStart, monthStart)) {
        if (resolved.source === 'database') {
          await this.db.update(schema.scrapingAccounts).set({ lastUsedAt: now }).where(eq(schema.scrapingAccounts.id, key.id));
        }
        return { ok: true, key: { id: key.id, provider: key.provider, secret: key.secret } };
      }
      atCeiling += 1;
    }
    const parts: string[] = [];
    if (atCeiling > 0) parts.push(`${atCeiling} at its hourly or monthly ceiling`);
    if (resting > 0) parts.push(`${resting} resting after a refusal`);
    return {
      ok: false,
      code: 'NO_KEY_AVAILABLE',
      detail: `All ${keys.length} scraping accounts for ${provider} are unavailable: ${parts.join(', ')}`,
    };
  }

  /**
   * The increment that makes a lease real: both windows or neither.
   *
   * The hour is written first because it is the cheaper ceiling to over-count, and the month is only
   * written if the hour had room. An account whose month is exhausted therefore ends up one over on the
   * hour, which errs towards resting the account sooner rather than spending past a ceiling. A ceiling
   * the plan does not state is simply absent from the condition: no ceiling is not a ceiling of zero.
   */
  async takeSlot(key: PoolKey, hourStart: Date, monthStart: Date): Promise<boolean> {
    const hourGuard = key.hourlyLimit === null ? sql`` : sql`where social_key_usage.used < ${key.hourlyLimit}`;
    const monthGuard = key.monthlyLimit === null ? sql`` : sql`where social_key_usage.used < ${key.monthlyLimit}`;
    const { rows } = (await this.db.execute(sql`
      with hour_ok as (
        insert into social_key_usage (key_id, "window", window_start, used)
        values (${key.id}, 'hour', ${hourStart}, 1)
        on conflict (key_id, "window", window_start) do update set used = social_key_usage.used + 1
        ${hourGuard}
        returning used
      ), month_ok as (
        insert into social_key_usage (key_id, "window", window_start, used)
        select ${key.id}, 'month', ${monthStart}, 1
        where exists (select 1 from hour_ok)
        on conflict (key_id, "window", window_start) do update set used = social_key_usage.used + 1
        ${monthGuard}
        returning used
      )
      select (select count(*) from hour_ok)::int as "hourOk", (select count(*) from month_ok)::int as "monthOk"
    `)) as unknown as { rows: { hourOk: number; monthOk: number }[] };
    return (rows[0]?.monthOk ?? 0) > 0;
  }

  /**
   * Gives back a slot that was reserved but demonstrably never spent.
   *
   * The reservation is taken before the call, so that two workers cannot both take the last unit of a
   * quota. That ordering has a cost: a call that fails before the provider could have counted it - a 5xx
   * before any body, a refused connection, a timeout before the response - leaves a unit reserved for a
   * request nobody answered. The unit is given back here, and only here: this method exists for the
   * failures where the provider certainly did not consume the request.
   *
   * The case it deliberately does not cover is the one where the outcome is unknown - a connection that
   * drops after the request was sent. Then the reservation stands. Losing one request of quota is the
   * cheap failure; a counter that drifts the other way lets the pool overspend a plan it cannot see.
   *
   * Both windows are decremented, floored at zero, and only for rows that exist: a legacy configuration
   * key has no usage row to correct, so there is nothing to give back.
   */
  async release(keyId: string, now = new Date()): Promise<boolean> {
    if (!UUID.test(keyId)) return false;
    const { rows } = (await this.db.execute(sql`
      with hour_back as (
        update social_key_usage set used = used - 1
        where key_id = ${keyId} and "window" = 'hour' and window_start = ${hourWindow(now)} and used > 0
        returning used
      ), month_back as (
        update social_key_usage set used = used - 1
        where key_id = ${keyId} and "window" = 'month' and window_start = ${monthWindow(now)} and used > 0
        returning used
      )
      select (select count(*) from hour_back)::int as "hourBack", (select count(*) from month_back)::int as "monthBack"
    `)) as unknown as { rows: { hourBack: number; monthBack: number }[] };
    const row = rows[0];
    return (row?.hourBack ?? 0) > 0 || (row?.monthBack ?? 0) > 0;
  }

  /**
   * Takes the provider's own numbers over the pool's count.
   *
   * Called with what the response said about its meter. When the provider's spent count differs from the
   * stored one, the stored one is corrected and the correction is returned, so the caller can record it
   * rather than letting a mistyped ceiling turn into a stream of 429s nobody can explain. Nothing is
   * corrected from half a report: both numbers or neither.
   */
  async reconcile(
    keyId: string,
    limits: ProviderLimits | null,
    now = new Date(),
  ): Promise<{ corrected: boolean; storedUsed: number | null; observedUsed: number | null }> {
    const observedUsed = spentFromLimits(limits);
    if (observedUsed === null || !UUID.test(keyId)) {
      return { corrected: false, storedUsed: null, observedUsed };
    }
    const { rows: stored } = (await this.db.execute(sql`
      select used from social_key_usage
      where key_id = ${keyId} and "window" = 'month' and window_start = ${monthWindow(now)}
    `)) as unknown as { rows: { used: number }[] };
    const storedUsed = stored[0]?.used ?? 0;
    if (storedUsed === observedUsed) return { corrected: false, storedUsed, observedUsed };
    await this.db.execute(sql`
      insert into social_key_usage (key_id, "window", window_start, used)
      values (${keyId}, 'month', ${monthWindow(now)}, ${observedUsed})
      on conflict (key_id, "window", window_start) do update set used = excluded.used
    `);
    return { corrected: true, storedUsed, observedUsed };
  }

  /**
   * The three ways a reserved call can end, settled in one place.
   *
   * `consumed` keeps the reservation and takes the provider's numbers; `unspent` gives the reservation
   * back because the provider cannot have counted the request; `unknown` keeps it, because that is the
   * case the reservation exists for. Rate limits and refusals are the pool's own vocabulary for what the
   * provider said, and they keep the reservation: a 429 is a request the provider counted.
   */
  async settle(
    keyId: string,
    outcome: CallOutcome,
    now = new Date(),
  ): Promise<{ released: boolean; corrected: boolean; storedUsed: number | null; observedUsed: number | null }> {
    switch (outcome.kind) {
      case 'consumed': {
        await this.reportOk(keyId, now);
        const correction = await this.reconcile(keyId, outcome.limits ?? null, now);
        return { released: false, ...correction };
      }
      case 'unspent': {
        const released = await this.release(keyId, now);
        await this.reportFailure(keyId, outcome.code, now);
        return { released, corrected: false, storedUsed: null, observedUsed: null };
      }
      case 'rate_limited': {
        await this.reportRateLimited(keyId, outcome.retryAfterSeconds ?? null, now, outcome.code);
        return { released: false, corrected: false, storedUsed: null, observedUsed: null };
      }
      case 'refused': {
        await this.reportAuthRejected(keyId, outcome.code, now);
        return { released: false, corrected: false, storedUsed: null, observedUsed: null };
      }
      case 'unknown':
      default: {
        // Nothing is given back and nothing is corrected: the request may or may not have been counted,
        // and the reservation is the only thing that keeps the pool on the safe side of that question.
        await this.reportFailure(keyId, outcome.kind === 'unknown' ? outcome.code : 'UNKNOWN', now);
        return { released: false, corrected: false, storedUsed: null, observedUsed: null };
      }
    }
  }

  /**
   * Rests an account the provider refused with a 429.
   *
   * The provider's own Retry-After wins when it sends one; otherwise the account rests for a minute. A
   * second, shorter refusal never shortens a rest already in force, so a burst of 429s cannot keep
   * waking an account the provider has told us to leave alone.
   */
  async reportRateLimited(keyId: string, retryAfterSeconds: number | null, now = new Date(), detail?: string): Promise<Date> {
    const seconds = retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : DEFAULT_COOLDOWN_SECONDS;
    return this.rest({ keyId, until: new Date(now.getTime() + seconds * 1000), reason: 'RATE_LIMITED', detail: detail ?? null, now });
  }

  /**
   * Rests an account whose credential the provider rejected.
   *
   * An hour, not a minute: a 401 is not a burst, it is a key that was revoked, rotated or typed wrong,
   * and retrying it every minute spends the pool's attempts on the one account that cannot answer.
   */
  async reportAuthRejected(keyId: string, detail: string, now = new Date()): Promise<Date> {
    return this.rest({ keyId, until: new Date(now.getTime() + AUTH_COOLDOWN_SECONDS * 1000), reason: 'AUTH_REJECTED', detail, now });
  }

  /**
   * Counts a failure that is not a refusal: a 5xx, a timeout, a body that is not JSON.
   *
   * One such failure does not rest an account - providers have bad minutes - but a run of them does, so
   * an account that is dead stops being tried before it has wasted a sweep's whole attempt budget. The
   * count is what the console shows even when the account is not resting yet.
   */
  async reportFailure(keyId: string, code: string, now = new Date()): Promise<{ consecutiveFailures: number; restingUntil: Date | null }> {
    // A legacy key from the configuration has an id of its own and no row to count against, so there is
    // nothing to increment: it still rests on a refusal, which is the part that changes behaviour.
    if (!UUID.test(keyId)) {
      const until = await this.rest({
        keyId,
        until: new Date(now.getTime() + REPEATED_FAILURE_COOLDOWN_SECONDS * 1000),
        reason: 'REPEATED_FAILURE',
        detail: code,
        now,
      });
      return { consecutiveFailures: REPEATED_FAILURE_THRESHOLD, restingUntil: until };
    }
    const { rows } = (await this.db.execute(sql`
      update scraping_accounts
      set consecutive_failures = consecutive_failures + 1,
          last_error_code = ${code},
          updated_at = ${now}
      where id = ${keyId}
      returning consecutive_failures as "consecutiveFailures"
    `)) as unknown as { rows: { consecutiveFailures: number }[] };
    const failures = rows[0]?.consecutiveFailures ?? 0;
    if (failures >= REPEATED_FAILURE_THRESHOLD) {
      const until = await this.rest({
        keyId,
        until: new Date(now.getTime() + REPEATED_FAILURE_COOLDOWN_SECONDS * 1000),
        reason: 'REPEATED_FAILURE',
        detail: `${failures} failures in a row, last ${code}`,
        now,
      });
      return { consecutiveFailures: failures, restingUntil: until };
    }
    return { consecutiveFailures: failures, restingUntil: null };
  }

  /** An account answered: the failure run is over, and the console's "last good read" is this moment. */
  async reportOk(keyId: string, now = new Date()): Promise<void> {
    if (!UUID.test(keyId)) return;
    await this.db.execute(sql`
      update scraping_accounts
      set consecutive_failures = 0, last_ok_at = ${now}, last_error_code = null, updated_at = ${now}
      where id = ${keyId}
    `);
  }

  private async rest(input: { keyId: string; until: Date; reason: string; detail: string | null; now: Date }): Promise<Date> {
    const { keyId, until, reason, detail, now } = input;
    // The stored value is what the pool will honour, so it is what is returned: a caller that asked for
    // a shorter rest learns the account is resting longer than it asked, not the other way round.
    const { rows } = (await this.db.execute(sql`
      insert into social_key_cooldowns (key_id, until, reason, detail, set_at)
      values (${keyId}, ${until}, ${reason}, ${detail}, ${now})
      on conflict (key_id) do update set
        until = greatest(social_key_cooldowns.until, excluded.until),
        reason = excluded.reason,
        detail = excluded.detail,
        set_at = excluded.set_at
      returning until
    `)) as unknown as { rows: { until: Date | string }[] };
    return new Date(rows[0]?.until ?? until);
  }

  /**
   * What a status screen may see: counts, ceilings and state, never a secret.
   *
   * Disabled accounts are included: a screen that hides them cannot answer "why is this provider only
   * using one account", and a disabled account is exactly the answer to that question.
   */
  /**
   * What a status screen may see: counts, ceilings and state, never a secret.
   *
   * This reads the rows without opening any of them, so a screen still lists the accounts when their
   * credentials cannot be opened. That is the one failure mode where the accounts exist and cannot be
   * used, and a list that went blank would hide exactly the thing worth seeing. Disabled accounts are
   * included too: a screen that hides them cannot answer "why is this provider only using one account".
   */
  async status(provider: string, now = new Date()): Promise<KeyStatus[]> {
    const rows = this.fixed
      ? []
      : await this.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.provider, provider));
    const keys: PoolKey[] = this.fixed
      ? this.fixed.filter((key) => key.provider === provider)
      : rows.length > 0
        ? rows.map((row) => ({
            id: row.id,
            provider: row.provider,
            label: row.label,
            secret: '',
            hourlyLimit: row.hourlyCallCeiling,
            monthlyLimit: row.monthlyCallCeiling,
            lastUsedAt: row.lastUsedAt,
          }))
        : loadKeyPool().keys.filter((key) => key.provider === provider);
    if (keys.length === 0) return [];
    const readable = rows.length === 0 || providerSealingConfigured();
    const hourStart = hourWindow(now);
    const monthStart = monthWindow(now);
    const { rows: usageRows } = (await this.db.execute(sql`
      select key_id as "keyId", "window", used
      from social_key_usage
      where window_start in (${hourStart}, ${monthStart})
    `)) as unknown as { rows: { keyId: string; window: string; used: number }[] };
    const { rows: restRows } = (await this.db.execute(sql`
      select key_id as "keyId", until, reason, detail from social_key_cooldowns where until > ${now}
    `)) as unknown as { rows: { keyId: string; until: Date | string; reason: string | null; detail: string | null }[] };
    const resting = new Map(restRows.map((row) => [row.keyId, row]));
    return keys.map((key) => {
      const row = rows.find((candidate) => candidate.id === key.id);
      const rest = resting.get(key.id);
      return {
        id: key.id,
        label: key.label,
        enabled: row?.enabled ?? true,
        hourlyUsed: usageRows.find((entry) => entry.keyId === key.id && entry.window === 'hour')?.used ?? 0,
        hourlyLimit: key.hourlyLimit,
        monthlyUsed: usageRows.find((entry) => entry.keyId === key.id && entry.window === 'month')?.used ?? 0,
        monthlyLimit: key.monthlyLimit,
        restingUntil: rest ? new Date(rest.until) : null,
        restReason: rest?.reason ?? null,
        restDetail: rest?.detail ?? null,
        lastUsedAt: key.lastUsedAt ?? null,
        lastOkAt: row?.lastOkAt ?? null,
        consecutiveFailures: row?.consecutiveFailures ?? 0,
        lastErrorCode: row?.lastErrorCode ?? null,
        readable,
      };
    });
  }

  /** The legacy configured keys for a provider, as pool entries. Used only by the transition bridge. */
  async legacyAccounts(provider: string): Promise<PoolKey[]> {
    if (this.fixed) return this.fixed.filter((key) => key.provider === provider);
    return loadKeyPool().keys.filter((key) => key.provider === provider);
  }

  /** Which of these accounts are resting right now, and why. Read by the pool resolver before it orders. */
  async restingAccounts(ids: string[], now = new Date()): Promise<Map<string, { until: Date; reason: string | null; detail: string | null }>> {
    if (ids.length === 0) return new Map();
    const idList = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
    const { rows } = (await this.db.execute(sql`
      select key_id as "keyId", until, reason, detail
      from social_key_cooldowns
      where until > ${now} and key_id in (${idList})
    `)) as unknown as { rows: { keyId: string; until: Date | string; reason: string | null; detail: string | null }[] };
    return new Map(rows.map((row) => [row.keyId, { until: new Date(row.until), reason: row.reason, detail: row.detail }]));
  }

  /** Old windows and expired rests are dropped once a sweep, so the two tables stay small. */
  async prune(now = new Date()): Promise<void> {
    const before = new Date(now.getTime() - USAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    await this.db.execute(sql`delete from social_key_usage where window_start < ${before}`);
    await this.db.execute(sql`delete from social_key_cooldowns where until < ${now}`);
  }
}
