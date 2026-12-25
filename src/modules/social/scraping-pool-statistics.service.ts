import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq, inArray, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { hourWindow, monthWindow } from './key-pool.js';
import { monthStartUtc } from './spend.service.js';
import { utcDayKey } from '../../common/local-day.js';

/** The first instant of the day the caller is in, as the log's timestamps are stored. */
function startOfUtcDay(now: Date): Date {
  return new Date(`${utcDayKey(now)}T00:00:00.000Z`);
}


/**
 * What a pool did, derived from the rows the collectors already write.
 *
 * There is no counter table and there must not be one. A counter written separately from the thing it
 * counts drifts, and a drifted statistic is worse than a slow one: it reads as authoritative while being
 * wrong. So every number here is a query over `social_fetch_log` (one row per call the collector made,
 * with the pool that made it, whether it succeeded, why it failed, and how many items came back) and over
 * `social_spend_reservations` (one row per reservation, with the pool on it).
 *
 * Two properties are deliberate:
 *
 * - The failure breakdown uses the codes the collector stored, which are the codes the resolver and the
 *   adapters already produce. A screen that invents its own vocabulary for a failure is unmatchable to
 *   the failure itself.
 * - One call, one pool. A call is leased through exactly one pool and its row carries that pool, so a
 *   pool's numbers are its own and there is nothing double counted to warn about. The account is the only
 *   place where figures across pools are summed, because the account is the unit that spends and the
 *   ceiling lives there. A shared account's total being larger than any one pool is therefore correct,
 *   not an inconsistency: the pool decides where a call goes, the account pays for it.
 */

export type PoolStatistics = {
  pool: string;
  provider: string;
  /** Calls the collector made through this pool in the current month. */
  calls: number;
  successes: number;
  failures: number;
  /** Failures by the code the collector stored, so the breakdown matches the failure it counts. */
  failuresByCode: { code: string; count: number }[];
  items: number;
  /**
   * What this pool's own calls reserved this month, in USD. A view, not a cap: a call is leased through
   * one pool, so this is that pool's share of the account's spending and never a ceiling.
   */
  attributedSpendUsd: number;
  accounts: {
    total: number;
    usable: number;
    resting: number;
    atCeiling: number;
    disabled: number;
  };
  lastCallAt: Date | null;
  /** Today's calls, so the frame's fourth tile is one call rather than a second one. */
  today: { calls: number; successes: number; failures: number };
  /**
   * Mean provider latency this month, in milliseconds, over the calls that measured one. Null when none has
   * been measured: "no measurement yet" is not zero milliseconds.
   */
  avgResponseMs: number | null;
  lastError: { code: string | null; detail: string | null; at: Date } | null;
  /** The last seven days, oldest first, one entry per day whether or not anything was read. */
  daily: { day: string; calls: number; successes: number; failures: number; items: number }[];
};

export type PoolsSummary = {
  monthStart: Date;
  pools: number;
  calls: number;
  successes: number;
  failures: number;
  items: number;
  /** Summed over pools. Each call belongs to one pool, so this is the pools' total and not a double count. */
  attributedSpendUsd: number;
  failuresByCode: { code: string; count: number }[];
  accounts: { total: number; usable: number; resting: number; atCeiling: number; disabled: number };
  today: { calls: number; successes: number; failures: number };
  avgResponseMs: number | null;
  /**
   * What is left of the month's allowances, one row per billing unit.
   *
   * Two providers bill in different units, so a single summed figure would add requests to compute units. The
   * coverage counts say how many accounts the figure covers, and `percentAvailable` is null when no account
   * declares a ceiling - a percentage of nothing is not 100%.
   */
  credit: {
    unit: string;
    ceiling: number;
    used: number;
    remaining: number;
    percentAvailable: number | null;
    coveredAccounts: number;
    totalAccounts: number;
  }[];
};

export type AccountStatistics = {
  accountId: string;
  label: string;
  provider: string;
  enabled: boolean;
  /** The plan's own allowances, and what this account has spent of them in the current windows. */
  hourly: { used: number; ceiling: number | null };
  monthly: { used: number; ceiling: number | null };
  calls: number;
  successes: number;
  failures: number;
  failuresByCode: { code: string; count: number }[];
  items: number;
  pools: string[];
  lastCallAt: Date | null;
  lastError: { code: string | null; detail: string | null; at: Date } | null;
  restingUntil: Date | null;
  restReason: string | null;
  /**
   * Money is deliberately absent. A reservation is written before an account is chosen, so attributing
   * dollars to an account here would be inventing a number; the account's real ceiling is its own call
   * allowances, and those are shown above.
   */
};

@Injectable()
export class ScrapingPoolStatisticsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async forPool(name: string, now = new Date()): Promise<PoolStatistics> {
    const [pool] = await this.db.select().from(schema.scrapingPools).where(eq(schema.scrapingPools.name, name));
    if (!pool) throw new NotFoundException(`no scraping pool named ${name}`);
    const monthStart = monthStartUtc(now);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const { rows: totals } = (await this.db.execute(sql`
      select count(*)::int as calls,
             count(*) filter (where ok)::int as successes,
             coalesce(sum(items), 0)::int as items,
             max(fetched_at) as "lastCallAt"
      from social_fetch_log
      where pool = ${name} and fetched_at >= ${monthStart}
    `)) as unknown as { rows: { calls: number; successes: number; items: number; lastCallAt: Date | string | null }[] };
    const total = totals[0] ?? { calls: 0, successes: 0, items: 0, lastCallAt: null };

    const { rows: failureRows } = (await this.db.execute(sql`
      select coalesce(failure_code, 'UNKNOWN') as code, count(*)::int as count
      from social_fetch_log
      where pool = ${name} and fetched_at >= ${monthStart} and not ok
      group by 1 order by 2 desc, 1
    `)) as unknown as { rows: { code: string; count: number }[] };

    const { rows: lastErrorRows } = (await this.db.execute(sql`
      select failure_code as code, failure_detail as detail, fetched_at as at
      from social_fetch_log
      where pool = ${name} and not ok
      order by fetched_at desc limit 1
    `)) as unknown as { rows: { code: string | null; detail: string | null; at: Date | string }[] };

    const { rows: spendRows } = (await this.db.execute(sql`
      select coalesce(sum(reserved_usd), 0)::float8 as usd
      from social_spend_reservations
      where pool = ${name} and month_start = ${monthStart} and state <> 'released'
    `)) as unknown as { rows: { usd: number }[] };

    const { rows: seriesRows } = (await this.db.execute(sql`
      select to_char(date_trunc('day', fetched_at), 'YYYY-MM-DD') as day,
             count(*)::int as calls,
             count(*) filter (where ok)::int as successes,
             coalesce(sum(items), 0)::int as items
      from social_fetch_log
      where pool = ${name} and fetched_at >= ${weekAgo}
      group by 1 order by 1
    `)) as unknown as { rows: { day: string; calls: number; successes: number; items: number }[] };
    const daily: PoolStatistics['daily'] = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const day = utcDayKey(new Date(now.getTime() - offset * 24 * 60 * 60 * 1000));
      const found = seriesRows.find((row) => row.day === day);
      const calls = found?.calls ?? 0;
      const successes = found?.successes ?? 0;
      daily.push({ day, calls, successes, failures: calls - successes, items: found?.items ?? 0 });
    }

    // Today, so the tile has today's number without a second call.
    const dayStart = startOfUtcDay(now);
    const { rows: todayRows } = (await this.db.execute(sql`
      select count(*)::int as calls, count(*) filter (where ok)::int as successes
      from social_fetch_log
      where pool = ${name} and fetched_at >= ${dayStart}
    `)) as unknown as { rows: { calls: number; successes: number }[] };
    const todayCalls = todayRows[0]?.calls ?? 0;
    const todaySuccesses = todayRows[0]?.successes ?? 0;

    // Latency is an average over the rows that actually measured one. No row measured means null, not zero:
    // "no measurement yet" and "instant" are different facts and only one of them is true.
    const { rows: latencyRows } = (await this.db.execute(sql`
      select round(avg(duration_ms))::int as ms, count(duration_ms)::int as measured
      from social_fetch_log
      where pool = ${name} and fetched_at >= ${monthStart} and duration_ms is not null
    `)) as unknown as { rows: { ms: number | null; measured: number }[] };

    const accounts = await this.accountState(pool.id, now);
    const lastErrorRow = lastErrorRows[0];
    return {
      pool: pool.name,
      provider: pool.provider,
      calls: total.calls,
      successes: total.successes,
      failures: total.calls - total.successes,
      failuresByCode: failureRows,
      items: total.items,
      attributedSpendUsd: Number(spendRows[0]?.usd ?? 0),
      accounts,
      lastCallAt: total.lastCallAt ? new Date(total.lastCallAt) : null,
      lastError: lastErrorRow ? { code: lastErrorRow.code, detail: lastErrorRow.detail, at: new Date(lastErrorRow.at) } : null,
      today: { calls: todayCalls, successes: todaySuccesses, failures: todayCalls - todaySuccesses },
      avgResponseMs: latencyRows[0]?.measured ? latencyRows[0].ms : null,
      daily,
    };
  }

  /**
   * One scraping account, across every pool it serves.
   *
   * This is the only view where figures from several pools are added together, because the account is the
   * unit that spends and the ceilings belong to it. Its total being larger than any single pool's is
   * therefore the expected shape, not a discrepancy: the pool decides where a call goes, the account pays.
   */
  async forAccount(accountId: string, now = new Date()): Promise<AccountStatistics> {
    const [account] = await this.db.select().from(schema.scrapingAccounts).where(eq(schema.scrapingAccounts.id, accountId));
    if (!account) throw new NotFoundException('no scraping account with that id');
    const monthStart = monthStartUtc(now);
    const { rows: totals } = (await this.db.execute(sql`
      select count(*)::int as calls,
             count(*) filter (where ok)::int as successes,
             coalesce(sum(items), 0)::int as items,
             max(fetched_at) as "lastCallAt"
      from social_fetch_log
      where scraping_account_id = ${accountId} and fetched_at >= ${monthStart}
    `)) as unknown as { rows: { calls: number; successes: number; items: number; lastCallAt: Date | string | null }[] };
    const total = totals[0] ?? { calls: 0, successes: 0, items: 0, lastCallAt: null };
    const { rows: failureRows } = (await this.db.execute(sql`
      select coalesce(failure_code, 'UNKNOWN') as code, count(*)::int as count
      from social_fetch_log
      where scraping_account_id = ${accountId} and fetched_at >= ${monthStart} and not ok
      group by 1 order by 2 desc, 1
    `)) as unknown as { rows: { code: string; count: number }[] };
    const { rows: lastErrorRows } = (await this.db.execute(sql`
      select failure_code as code, failure_detail as detail, fetched_at as at
      from social_fetch_log
      where scraping_account_id = ${accountId} and not ok
      order by fetched_at desc limit 1
    `)) as unknown as { rows: { code: string | null; detail: string | null; at: Date | string }[] };
    const { rows: usageRows } = (await this.db.execute(sql`
      select coalesce(sum(used) filter (where "window" = 'hour'), 0)::int as "hourUsed",
             coalesce(sum(used) filter (where "window" = 'month'), 0)::int as "monthUsed"
      from social_key_usage
      where key_id = ${accountId}
        and window_start in (date_trunc('hour', ${now.toISOString()}::timestamptz), date_trunc('month', ${now.toISOString()}::timestamptz))
    `)) as unknown as { rows: { hourUsed: number; monthUsed: number }[] };
    const { rows: restRows } = (await this.db.execute(sql`
      select until, reason from social_key_cooldowns where key_id = ${accountId} and until > ${now} limit 1
    `)) as unknown as { rows: { until: Date | string; reason: string | null }[] };
    const { rows: poolRows } = (await this.db.execute(sql`
      select p.name from scraping_pool_accounts m join scraping_pools p on p.id = m.pool_id
      where m.account_id = ${accountId} order by p.name
    `)) as unknown as { rows: { name: string }[] };
    const lastErrorRow = lastErrorRows[0];
    return {
      accountId,
      label: account.label,
      provider: account.provider,
      enabled: account.enabled,
      hourly: { used: usageRows[0]?.hourUsed ?? 0, ceiling: account.hourlyCallCeiling },
      monthly: { used: usageRows[0]?.monthUsed ?? 0, ceiling: account.monthlyCallCeiling },
      calls: total.calls,
      successes: total.successes,
      failures: total.calls - total.successes,
      failuresByCode: failureRows,
      items: total.items,
      pools: poolRows.map((row) => row.name),
      lastCallAt: total.lastCallAt ? new Date(total.lastCallAt) : null,
      lastError: lastErrorRow ? { code: lastErrorRow.code, detail: lastErrorRow.detail, at: new Date(lastErrorRow.at) } : null,
      restingUntil: restRows[0] ? new Date(restRows[0].until) : null,
      restReason: restRows[0]?.reason ?? null,
    };
  }

  /** Every pool, summed. The per-pool rows stay the place to look when the summary says something is off. */
  async summary(now = new Date()): Promise<PoolsSummary> {
    const pools = await this.db.select({ name: schema.scrapingPools.name }).from(schema.scrapingPools);
    const perPool: PoolStatistics[] = [];
    for (const pool of pools) perPool.push(await this.forPool(pool.name, now));
    const byCode = new Map<string, number>();
    for (const pool of perPool) for (const failure of pool.failuresByCode) byCode.set(failure.code, (byCode.get(failure.code) ?? 0) + failure.count);

    const dayStart = startOfUtcDay(now);
    const { rows: todayRows } = (await this.db.execute(sql`
      select count(*)::int as calls, count(*) filter (where ok)::int as successes
      from social_fetch_log
      where fetched_at >= ${dayStart}
    `)) as unknown as { rows: { calls: number; successes: number }[] };
    const todayCalls = todayRows[0]?.calls ?? 0;
    const todaySuccesses = todayRows[0]?.successes ?? 0;

    const { rows: latencyRows } = (await this.db.execute(sql`
      select round(avg(duration_ms))::int as ms, count(duration_ms)::int as measured
      from social_fetch_log
      where fetched_at >= ${monthStartUtc(now)} and duration_ms is not null
    `)) as unknown as { rows: { ms: number | null; measured: number }[] };

    // The credit tile: what is left of the month's allowances, per unit. Two providers bill in different
    // units, so one summed figure would add requests to compute units - arithmetically possible and
    // meaningless. Per unit, and the coverage says how many accounts the figure actually covers.
    const { rows: creditRows } = (await this.db.execute(sql`
      select a.quota_unit as unit,
             count(*)::int as "totalAccounts",
             count(*) filter (where a.monthly_call_ceiling is not null)::int as "coveredAccounts",
             coalesce(sum(a.monthly_call_ceiling), 0)::int as ceiling,
             coalesce(sum(case when a.monthly_call_ceiling is not null then coalesce(u.used, 0) else 0 end), 0)::int as used
      from scraping_accounts a
      left join (
        select key_id, sum(used)::int as used
        from social_key_usage
        where "window" = 'month' and window_start = date_trunc('month', ${now.toISOString()}::timestamptz)
        group by key_id
      ) u on u.key_id = a.id::text
      where a.enabled
      group by a.quota_unit
      order by a.quota_unit
    `)) as unknown as {
      rows: { unit: string; totalAccounts: number; coveredAccounts: number; ceiling: number; used: number }[];
    };
    const credit = creditRows.map((row) => {
      const remaining = row.ceiling - row.used;
      return {
        unit: row.unit,
        ceiling: row.ceiling,
        used: row.used,
        remaining,
        // Only over the accounts that declare a ceiling, and null when none does: a percentage of nothing is
        // not 100%.
        percentAvailable: row.ceiling > 0 ? Math.round((remaining / row.ceiling) * 1000) / 10 : null,
        coveredAccounts: row.coveredAccounts,
        totalAccounts: row.totalAccounts,
      };
    });

    return {
      monthStart: monthStartUtc(now),
      pools: perPool.length,
      calls: perPool.reduce((sum, pool) => sum + pool.calls, 0),
      successes: perPool.reduce((sum, pool) => sum + pool.successes, 0),
      failures: perPool.reduce((sum, pool) => sum + pool.failures, 0),
      items: perPool.reduce((sum, pool) => sum + pool.items, 0),
      attributedSpendUsd: perPool.reduce((sum, pool) => sum + pool.attributedSpendUsd, 0),
      failuresByCode: [...byCode.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
      today: { calls: todayCalls, successes: todaySuccesses, failures: todayCalls - todaySuccesses },
      avgResponseMs: latencyRows[0]?.measured ? latencyRows[0].ms : null,
      credit,
      accounts: {
        total: perPool.reduce((sum, pool) => sum + pool.accounts.total, 0),
        usable: perPool.reduce((sum, pool) => sum + pool.accounts.usable, 0),
        resting: perPool.reduce((sum, pool) => sum + pool.accounts.resting, 0),
        atCeiling: perPool.reduce((sum, pool) => sum + pool.accounts.atCeiling, 0),
        disabled: perPool.reduce((sum, pool) => sum + pool.accounts.disabled, 0),
      },
    };
  }

  /**
   * The state of a pool's accounts, in the four readings a person needs: usable, resting, at its ceiling,
   * switched off. Counted from the same tables the resolver reads, so the screen and the behaviour cannot
   * disagree about whether a pool has anything to spend.
   */
  private async accountState(poolId: string, now: Date): Promise<PoolStatistics['accounts']> {
    // Four small reads rather than one join: each one is a shape the rest of this module already uses,
    // and the arithmetic that turns them into the four readings is easier to check than a five-table
    // query with casts in it.
    const members = await this.db
      .select({ accountId: schema.scrapingPoolAccounts.accountId, enabled: schema.scrapingPoolAccounts.enabled })
      .from(schema.scrapingPoolAccounts)
      .where(eq(schema.scrapingPoolAccounts.poolId, poolId));
    if (members.length === 0) return { total: 0, usable: 0, resting: 0, atCeiling: 0, disabled: 0 };
    const ids = members.map((member) => member.accountId);
    const idList = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
    const accounts = await this.db
      .select({
        id: schema.scrapingAccounts.id,
        enabled: schema.scrapingAccounts.enabled,
        hourlyCeiling: schema.scrapingAccounts.hourlyCallCeiling,
        monthlyCeiling: schema.scrapingAccounts.monthlyCallCeiling,
      })
      .from(schema.scrapingAccounts)
      .where(inArray(schema.scrapingAccounts.id, ids));
    const { rows: usageRows } = (await this.db.execute(sql`
      select key_id as "keyId", "window", used
      from social_key_usage
      where window_start in (${hourWindow(now)}, ${monthWindow(now)}) and key_id in (${idList})
    `)) as unknown as { rows: { keyId: string; window: string; used: number }[] };
    const { rows: restRows } = (await this.db.execute(sql`
      select key_id as "keyId", until from social_key_cooldowns where until > ${now} and key_id in (${idList})
    `)) as unknown as { rows: { keyId: string; until: Date | string }[] };
    const resting = new Set(restRows.map((row) => row.keyId));
    const used = (keyId: string, window: 'hour' | 'month') => usageRows.find((row) => row.keyId === keyId && row.window === window)?.used ?? 0;
    const state = { total: members.length, usable: 0, resting: 0, atCeiling: 0, disabled: 0 };
    for (const member of members) {
      const account = accounts.find((row) => row.id === member.accountId);
      if (!account || !account.enabled || !member.enabled) {
        state.disabled += 1;
        continue;
      }
      if (resting.has(account.id)) {
        state.resting += 1;
        continue;
      }
      const atHour = account.hourlyCeiling !== null && used(account.id, 'hour') >= account.hourlyCeiling;
      const atMonth = account.monthlyCeiling !== null && used(account.id, 'month') >= account.monthlyCeiling;
      if (atHour || atMonth) {
        state.atCeiling += 1;
        continue;
      }
      state.usable += 1;
    }
    return state;
  }
}
