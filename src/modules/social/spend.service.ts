import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Db } from '../../db/db.js';
import { ScrapingPoolsService } from './scraping-pools.service.js';
import { utcDayKey } from '../../common/local-day.js';

/**
 * The money side of a metered provider: one monthly ceiling, and a reservation per call.
 *
 * The key pool already caps how many calls a plan allows, in counts. Counts are not money: a call that
 * returns a thousand results costs a thousand times one that returns one, so a pool that is inside its
 * call ceiling can still spend a month's budget in an afternoon. This service is the ceiling in dollars.
 *
 * Three rules, and the third is the one that decides whether the ceiling is real:
 *
 * 1. A reservation is written before the call and is the worst case for that call, never a guess at
 *    the average. The provider's own `maxItems` and `maxTotalChargeUsd` cap the call at that figure,
 *    so a call that goes wrong cannot cost more than what was reserved for it.
 * 2. What is spent is the larger of the ledger and the provider's own billed figure for the month.
 *    The ledger knows what this deployment dispatched; the billed figure knows everything the account
 *    spent, including calls made elsewhere and any usage this ledger never saw. Taking the larger
 *    means neither can hide spending from the other.
 * 3. A billed figure that cannot be read is not a zero and not the last value: it blocks every metered
 *    call. A ceiling whose enforcement depends on a successful read of the thing it is capping fails
 *    exactly when the network does, which is also when a retry loop is most likely to be running.
 */

/** The provider's own account usage: the number that actually gets billed, not our belief about it. */
export const MONTHLY_USAGE_URL = 'https://api.apify.com/v2/users/me/usage/monthly';

/** How long the usage read may take before it is treated as a read that did not happen. */
const USAGE_TIMEOUT_MS = 20_000;

/** Where the ledger's money lives, and how long one reservation may be assumed to cover. */
const ADVISORY_LOCK_KEY = 'social_spend_ledger';

export type SpendConfig = {
  /** The monthly ceiling in USD. Null means none is configured, and none configured means no spending. */
  monthlyCapUsd: number | null;
  /** What one charged result costs, in USD. Null means unknown, and unknown cannot be reserved for. */
  resultPriceUsd: number | null;
  /** How many results one call may be charged for. The provider enforces it; we reserve against it. */
  maxResultsPerCall: number;
};

function positiveNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Reads the budget from configuration.
 *
 * The ceiling is configuration and not a constant because it is the owner's number, not ours: it
 * changes when he changes it, without a release. A missing or unparseable ceiling reads as null, which
 * blocks spending rather than opening it - the failure mode of a typo must never be an unbounded bill.
 */
export function loadSpendConfig(env: NodeJS.ProcessEnv = process.env): SpendConfig {
  const maxResults = Number(env.SOCIAL_MAX_RESULTS_PER_CALL);
  return {
    monthlyCapUsd: positiveNumber(env.SOCIAL_MONTHLY_BUDGET_USD),
    resultPriceUsd: positiveNumber(env.SOCIAL_RESULT_PRICE_USD),
    maxResultsPerCall: Number.isInteger(maxResults) && maxResults > 0 ? maxResults : 1,
  };
}

/** The first instant of the month a reading counts against, in UTC: the provider's cycles are not ours. */
export function monthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export type BilledRead =
  | { ok: true; usd: number; cycleStart: Date | null; cycleEnd: Date | null }
  | { ok: false; detail: string };

export type ReserveResult =
  | { ok: true; id: string; spentUsd: number; reservedUsd: number }
  | { ok: false; code: 'NO_CAP' | 'NO_PRICE' | 'OVER_CAP'; detail: string };

/** How a reservation ended. `unknown` is a call whose outcome we could not establish, and it stays held. */
export type ReservationState = 'reserved' | 'spent' | 'unknown' | 'released';

@Injectable()
export class SocialSpendService {
  private readonly logger = new Logger(SocialSpendService.name);
  private readonly config: SpendConfig;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly pools: ScrapingPoolsService,
    // The provider whose account is billed. Named once here so no collector has to know it.
    @Optional() private readonly provider: string = 'apify',
    @Optional() config?: SpendConfig,
    // The seam a test replaces; the deployment always gets global fetch.
    @Optional() private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.config = config ?? loadSpendConfig();
  }

  monthlyCapUsd(): number | null {
    return this.config.monthlyCapUsd;
  }

  resultPriceUsd(): number | null {
    return this.config.resultPriceUsd;
  }

  maxResultsPerCall(): number {
    return this.config.maxResultsPerCall;
  }

  /** The worst case one call may cost, which is what gets reserved before it is made. */
  worstCaseUsd(): number | null {
    const price = this.config.resultPriceUsd;
    if (price === null) return null;
    return price * this.config.maxResultsPerCall;
  }

  /**
   * The provider's own month-to-date billed figure.
   *
   * Anything other than a clean number is a failed read: a 500, a timeout, a body that is not JSON, or
   * a field that is missing or not a number. None of them is zero, and none of them falls back to a
   * remembered value, because the caller's rule is that an unreadable bill blocks the spending.
   */
  async readBilled(now: Date = new Date()): Promise<BilledRead> {
    const lease = await this.pools.acquireProvider(this.provider);
    if (!lease.ok) return { ok: false, detail: lease.detail };
    const date = utcDayKey(now);
    let response: Response;
    try {
      response = await this.fetchImpl(`${MONTHLY_USAGE_URL}?date=${date}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${lease.lease.secret}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
      });
    } catch (error) {
      return { ok: false, detail: `${this.provider} usage read failed: ${(error as Error).message}` };
    }
    if (!response.ok) return { ok: false, detail: `${this.provider} usage read returned ${response.status}` };
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      return { ok: false, detail: `${this.provider} usage read returned a body that is not JSON: ${(error as Error).message}` };
    }
    const data = (body as { data?: Record<string, unknown> } | null)?.data;
    if (!data) return { ok: false, detail: `${this.provider} usage read returned no data` };
    // The after-discount figure is the one that appears on the invoice; the before-discount one would
    // reserve money the account was never charged.
    const usd = data.totalUsageCreditsUsdAfterVolumeDiscount;
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) {
      return { ok: false, detail: `${this.provider} usage read returned no usable total` };
    }
    const cycle = data.usageCycle as { startAt?: unknown; endAt?: unknown } | undefined;
    const asDate = (value: unknown): Date | null => {
      if (typeof value !== 'string') return null;
      const at = new Date(value);
      return Number.isNaN(at.getTime()) ? null : at;
    };
    return { ok: true, usd, cycleStart: asDate(cycle?.startAt), cycleEnd: asDate(cycle?.endAt) };
  }

  /**
   * Writes one reservation, or refuses it.
   *
   * The lock is held for the transaction so two sweeps cannot both read the same month's total and
   * both decide there is room; the check and the write are one step, which is what makes the ceiling
   * hold under concurrency rather than only under a single caller.
   */
  async reserve(input: {
    dispatchId: string;
    reservedUsd: number;
    billedUsd: number;
    now?: Date;
  }): Promise<ReserveResult> {
    const cap = this.config.monthlyCapUsd;
    if (cap === null) {
      return { ok: false, code: 'NO_CAP', detail: 'No monthly budget is configured, so nothing may be spent' };
    }
    if (!Number.isFinite(input.reservedUsd) || input.reservedUsd <= 0) {
      return { ok: false, code: 'NO_PRICE', detail: 'The worst case for this call is not a positive amount' };
    }
    const monthStart = monthStartUtc(input.now ?? new Date());
    const reservedUsd = input.reservedUsd;
    return await this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ADVISORY_LOCK_KEY}))`);
      const { rows } = (await tx.execute(sql`
        select coalesce(sum(reserved_usd), 0)::float8 as "ledgerUsd"
        from social_spend_reservations
        where month_start = ${monthStart} and state <> 'released'
      `)) as unknown as { rows: { ledgerUsd: number }[] };
      const ledgerUsd = Number(rows[0]?.ledgerUsd ?? 0);
      // The billed figure may include spending this ledger never saw; the ledger may be ahead of a
      // billing figure that lags. The larger of the two is the honest estimate of the month.
      const spentUsd = Math.max(ledgerUsd, input.billedUsd);
      if (spentUsd + reservedUsd > cap + 1e-9) {
        return {
          ok: false as const,
          code: 'OVER_CAP' as const,
          detail: `Reserving ${reservedUsd.toFixed(4)} USD would take the month past its ${cap.toFixed(2)} USD ceiling (${spentUsd.toFixed(4)} USD already committed)`,
        };
      }
      const inserted = (await tx.execute(sql`
        insert into social_spend_reservations (provider, month_start, dispatch_id, reserved_usd, state)
        values (${this.provider}, ${monthStart}, ${input.dispatchId}, ${reservedUsd}, 'reserved')
        on conflict (dispatch_id) do nothing
        returning id
      `)) as unknown as { rows: { id: string }[] };
      const id = inserted.rows[0]?.id;
      if (!id) {
        // The same dispatch id twice is one call, not two: a retry of this function must not reserve
        // the money twice, and must not pretend it is a fresh call either.
        return { ok: false as const, code: 'OVER_CAP' as const, detail: 'This dispatch was already reserved' };
      }
      return { ok: true as const, id, spentUsd, reservedUsd };
    });
  }

  /**
   * Closes a reservation.
   *
   * `released` gives the money back for a call that provably cost nothing (no key, a refusal before any
   * result was charged). `unknown` is the important one: a call whose outcome we could not establish
   * keeps its reservation until the month rolls over, because a provider that charged us for a call we
   * never saw answered is exactly the case that would otherwise spend twice.
   */
  async close(id: string, state: ReservationState, reason?: string): Promise<void> {
    await this.db.execute(sql`
      update social_spend_reservations
      set state = ${state}, reason = ${reason ?? null}, settled_at = now()
      where id = ${id}::uuid and state = 'reserved'
    `);
  }

  /** What this month's ledger holds, for a status screen or a log line. */
  async committedUsd(now: Date = new Date()): Promise<number> {
    const { rows } = (await this.db.execute(sql`
      select coalesce(sum(reserved_usd), 0)::float8 as "usd"
      from social_spend_reservations
      where month_start = ${monthStartUtc(now)} and state <> 'released'
    `)) as unknown as { rows: { usd: number }[] };
    return Number(rows[0]?.usd ?? 0);
  }

  /** The line that answers "why is the bill what it is" three months from now. */
  logMonthToDate(billedUsd: number, now: Date = new Date()): void {
    const cap = this.config.monthlyCapUsd;
    this.logger.log(
      `social spend: billed ${billedUsd.toFixed(4)} USD month-to-date${cap === null ? ' (no ceiling configured)' : ` of ${cap.toFixed(2)} USD`} for ${utcDayKey(now)}`,
    );
  }
}
