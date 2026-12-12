import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { DB, type Db } from '../../db/db.js';

/**
 * The pool of scraping-provider keys, and the two ceilings each one carries.
 *
 * A platform that publishes its own API is read with the influencer's grant and needs none of this.
 * The platforms that publish nothing readable are read through a provider that meters a key by the
 * hour and by the month, and one key is one plan: the ceilings belong to the plan, not to this
 * product, which is why they travel with the key in configuration instead of being guessed here.
 *
 * The pool is keyed by provider, never by platform. Two platforms that ride the same provider draw on
 * the same allowance, so a new platform adds an adapter and nothing else - not a second key, not a
 * second pool, not a second quota to keep in step.
 */

/** How long a key rests after a 429 that carried no Retry-After. */
export const DEFAULT_COOLDOWN_SECONDS = 60;

/** Usage rows older than this are pruned: the monthly window is the longest one that is read. */
const USAGE_RETENTION_DAYS = 40;

const keySchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  secret: z.string().min(1),
  // The plan's ceilings. Both are required: a key with an unknown ceiling is a key that can overspend.
  hourlyLimit: z.number().int().positive(),
  monthlyLimit: z.number().int().positive(),
});

export type PoolKey = z.infer<typeof keySchema>;

/** A key as the caller sees it: the secret, and nothing about whose plan it is. */
export type LeasedKey = { id: string; provider: string; secret: string };

export type AcquireResult =
  | { ok: true; key: LeasedKey }
  | { ok: false; code: 'NO_KEY_CONFIGURED' | 'NO_KEY_AVAILABLE'; detail: string };

export type KeyStatus = {
  id: string;
  hourlyUsed: number;
  hourlyLimit: number;
  monthlyUsed: number;
  monthlyLimit: number;
  restingUntil: Date | null;
};

/**
 * Reads the pool from configuration.
 *
 * The secret lives here and nowhere else: it is never logged, never stored, and never returned by the
 * status read a screen uses. An entry that does not parse is named by its position and its id - never
 * by its secret - and dropped, because a half-read key is worse than a missing one.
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
    keys.push(result.data);
  });
  return { keys, rejected };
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
  private readonly keys: PoolKey[];

  // The keys arrive from configuration; the second parameter exists so a test can hand the pool its
  // own ceilings without touching the environment. Nest passes undefined and the pool reads the env.
  constructor(@Inject(DB) private readonly db: Db, @Optional() keys?: PoolKey[]) {
    const loaded = keys ? { keys, rejected: [] } : loadKeyPool();
    this.keys = loaded.keys;
    for (const rejection of loaded.rejected) this.logger.warn(`scraper key ignored: ${rejection}`);
  }

  providers(): string[] {
    return [...new Set(this.keys.map((key) => key.provider))].sort();
  }

  configured(provider: string): boolean {
    return this.keys.some((key) => key.provider === provider);
  }

  /**
   * One key with room on both ceilings, or a named reason there is none.
   *
   * The read below only decides the order keys are tried in, cheapest-used first, so load spreads
   * instead of hammering the first key of the list. The decision itself is the increment: one
   * statement that adds to both windows only if both are still under their ceiling, so two collectors
   * asking at the same instant cannot both take the last unit of a quota.
   */
  async acquire(provider: string, now = new Date()): Promise<AcquireResult> {
    const keys = this.keys.filter((key) => key.provider === provider);
    if (keys.length === 0) {
      return {
        ok: false,
        code: 'NO_KEY_CONFIGURED',
        detail: `No key is configured for ${provider}, so nothing can be read through it`,
      };
    }
    const hourStart = hourWindow(now);
    const monthStart = monthWindow(now);
    const ids = keys.map((key) => key.id);
    const idList = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );

    const { rows: usageRows } = (await this.db.execute(sql`
      select key_id as "keyId", "window", used
      from social_key_usage
      where window_start in (${hourStart}, ${monthStart}) and key_id in (${idList})
    `)) as unknown as { rows: { keyId: string; window: string; used: number }[] };
    const used = (keyId: string, window: 'hour' | 'month') =>
      usageRows.find((row) => row.keyId === keyId && row.window === window)?.used ?? 0;

    const { rows: restRows } = (await this.db.execute(sql`
      select key_id as "keyId", until from social_key_cooldowns where until > ${now}
    `)) as unknown as { rows: { keyId: string; until: Date | string }[] };
    const restingUntil = new Map(restRows.map((row) => [row.keyId, new Date(row.until)]));

    const ordered = [...keys].sort((a, b) => used(a.id, 'hour') - used(b.id, 'hour'));
    let atCeiling = 0;
    let resting = 0;
    for (const key of ordered) {
      const until = restingUntil.get(key.id);
      if (until) {
        resting += 1;
        continue;
      }
      if (await this.take(key, hourStart, monthStart)) {
        return { ok: true, key: { id: key.id, provider: key.provider, secret: key.secret } };
      }
      atCeiling += 1;
    }
    const parts: string[] = [];
    if (atCeiling > 0) parts.push(`${atCeiling} at its hourly or monthly ceiling`);
    if (resting > 0) parts.push(`${resting} resting after a 429`);
    return {
      ok: false,
      code: 'NO_KEY_AVAILABLE',
      detail: `All ${keys.length} keys for ${provider} are unavailable: ${parts.join(', ')}`,
    };
  }

  /**
   * The increment that makes a lease real: both windows or neither.
   *
   * The hour is written first because it is the cheaper ceiling to over-count, and the month is only
   * written if the hour had room. A key whose month is exhausted therefore ends up one over on the
   * hour, which errs towards resting the key sooner rather than spending past a ceiling.
   */
  private async take(key: PoolKey, hourStart: Date, monthStart: Date): Promise<boolean> {
    const { rows } = (await this.db.execute(sql`
      with hour_ok as (
        insert into social_key_usage (key_id, "window", window_start, used)
        values (${key.id}, 'hour', ${hourStart}, 1)
        on conflict (key_id, "window", window_start) do update set used = social_key_usage.used + 1
        where social_key_usage.used < ${key.hourlyLimit}
        returning used
      ), month_ok as (
        insert into social_key_usage (key_id, "window", window_start, used)
        select ${key.id}, 'month', ${monthStart}, 1
        where exists (select 1 from hour_ok)
        on conflict (key_id, "window", window_start) do update set used = social_key_usage.used + 1
        where social_key_usage.used < ${key.monthlyLimit}
        returning used
      )
      select (select count(*) from hour_ok)::int as "hourOk", (select count(*) from month_ok)::int as "monthOk"
    `)) as unknown as { rows: { hourOk: number; monthOk: number }[] };
    return (rows[0]?.monthOk ?? 0) > 0;
  }

  /**
   * Rests a key the provider just refused.
   *
   * The provider's own Retry-After wins when it sends one; otherwise the key rests for a minute. A
   * second, shorter refusal never shortens a rest already in force, so a burst of 429s cannot keep
   * waking a key the provider has told us to leave alone.
   */
  async reportRateLimited(keyId: string, retryAfterSeconds: number | null, now = new Date()): Promise<Date> {
    const seconds = retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : DEFAULT_COOLDOWN_SECONDS;
    const until = new Date(now.getTime() + seconds * 1000);
    // The stored value is what the pool will honour, so it is what is returned: a caller that asked
    // for a shorter rest learns the key is resting longer than it asked, not the other way round.
    const { rows } = (await this.db.execute(sql`
      insert into social_key_cooldowns (key_id, until, reason, set_at)
      values (${keyId}, ${until}, 'RATE_LIMITED', ${now})
      on conflict (key_id) do update set
        until = greatest(social_key_cooldowns.until, excluded.until),
        reason = excluded.reason,
        set_at = excluded.set_at
      returning until
    `)) as unknown as { rows: { until: Date | string }[] };
    return new Date(rows[0]?.until ?? until);
  }

  /** What a status screen may see: counts and ceilings, never a secret. */
  async status(provider: string, now = new Date()): Promise<KeyStatus[]> {
    const keys = this.keys.filter((key) => key.provider === provider);
    if (keys.length === 0) return [];
    const hourStart = hourWindow(now);
    const monthStart = monthWindow(now);
    const { rows: usageRows } = (await this.db.execute(sql`
      select key_id as "keyId", "window", used
      from social_key_usage
      where window_start in (${hourStart}, ${monthStart})
    `)) as unknown as { rows: { keyId: string; window: string; used: number }[] };
    const { rows: restRows } = (await this.db.execute(sql`
      select key_id as "keyId", until from social_key_cooldowns where until > ${now}
    `)) as unknown as { rows: { keyId: string; until: Date | string }[] };
    const restingUntil = new Map(restRows.map((row) => [row.keyId, new Date(row.until)]));
    return keys.map((key) => ({
      id: key.id,
      hourlyUsed: usageRows.find((row) => row.keyId === key.id && row.window === 'hour')?.used ?? 0,
      hourlyLimit: key.hourlyLimit,
      monthlyUsed: usageRows.find((row) => row.keyId === key.id && row.window === 'month')?.used ?? 0,
      monthlyLimit: key.monthlyLimit,
      restingUntil: restingUntil.get(key.id) ?? null,
    }));
  }

  /** Old windows and expired rests are dropped once a sweep, so the two tables stay small. */
  async prune(now = new Date()): Promise<void> {
    const before = new Date(now.getTime() - USAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    await this.db.execute(sql`delete from social_key_usage where window_start < ${before}`);
    await this.db.execute(sql`delete from social_key_cooldowns where until < ${now}`);
  }
}
