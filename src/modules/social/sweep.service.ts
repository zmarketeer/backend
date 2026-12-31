import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { DB, type Db } from '../../db/db.js';
import { AccountCollectorService } from './account-collector.service.js';
import { profileDue, type ProfileSyncState } from './profile-cadence.js';
import { SocialSpendService } from './spend.service.js';
import type { AccountGrant, PullLimits, SocialPlatform } from './platform.js';
import { todayInOperatingZone } from '../../common/local-day.js';

export type SweepSummary = {
  /** Grants the sweep read, whatever the outcome. */
  read: number;
  /** Accounts whose numbers were written. */
  written: number;
  /** Grants that produced no numbers, with the reason the adapter gave. */
  failed: { platform: SocialPlatform; accountId: string; code: string; detail: string }[];
  /** Platforms that have a grant but no configured adapter, named rather than silently skipped. */
  unconfigured: SocialPlatform[];
  /** Accounts left alone because their last successful read is still inside the fifteen-day cadence. */
  skipped: number;
  /** The provider's own month-to-date billed figure this run reconciled against, when one was read. */
  billedUsd: number | null;
  /**
   * Set when the sweep stopped early, with the reason. A blocked sweep makes no provider call at all:
   * the whole point of the ceiling is that the run that cannot account for the money does not spend it.
   */
  blocked: { code: string; detail: string } | null;
};

type GrantRow = {
  accountId: string;
  platform: SocialPlatform;
  externalAccountId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | string | null;
  scopes: string[];
  handle: string;
  grantUpdatedAt: Date | string;
  lastOkAt: Date | string | null;
  handleAtLastOk: string | null;
  stateGrantUpdatedAt: Date | string | null;
};

/** Failures that provably cost nothing: the provider never read anything it could charge for. */
const FREE_FAILURES = new Set(['NOT_CONFIGURED', 'NOT_AUTHORIZED', 'RATE_LIMITED', 'UNSUPPORTED']);

/**
 * The read of every account that has a grant, inside two limits that did not exist before it paid a bill.
 *
 * The first is time. WORK.md item 21 asks for a profile read every fifteen days, and reading every
 * account every day buys the same unchanged numbers at full price. `profileDue` owns that rule.
 *
 * The second is money. A metered provider charges per result, so each call is preceded by a
 * reservation for its worst case and handed the same figure as the provider's own cap. If the month's
 * ceiling cannot cover the next call, the sweep stops rather than continuing on credit, and a billed
 * figure it cannot read stops it before the first call rather than after the last.
 *
 * One place still knows how a reading becomes a row: today's metric snapshot is upserted and the
 * account's own follower count and avatar are updated. Everything platform-specific stays in the
 * adapters, so this service never learns a platform's name.
 */
@Injectable()
export class SocialSweepService {
  private readonly logger = new Logger(SocialSweepService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly accounts: AccountCollectorService,
    private readonly spend: SocialSpendService,
  ) {}

  async run(now = new Date()): Promise<SweepSummary> {
    const rows = await this.loadGrants();
    const summary: SweepSummary = {
      read: 0,
      written: 0,
      failed: [],
      unconfigured: [],
      skipped: 0,
      billedUsd: null,
      blocked: null,
    };

    const due = this.selectDueGrants(rows, now, summary);
    const budget = await this.preflightMeteredBudget(due, now, summary);
    if (!budget.ok) return summary;

    // The operating day, not the UTC day: both readers of `metric_snapshots.day` window on the operating day
    // (`brands.service.ts` for the dashboard, `influencers.service.ts` for the profile figures), and a bucket
    // written on a key the readers do not use is two designs sharing a table.
    const day = todayInOperatingZone(now);
    for (const row of due) {
      const stop = await this.sweepSingleGrant({ row, day, now, billedUsd: budget.billedUsd, summary });
      if (stop) break;
    }
    this.report(summary);
    return summary;
  }

  /**
   * What this run did, said in the worker's own log.
   *
   * Without this line a sweep that could not read anything looks exactly like a sweep that read and found
   * nothing new: the failure detail went to `social_fetch_log` and nowhere else, so the only surface that
   * could tell them apart was a screen somebody had to think to open. The summary is the difference
   * between "no new posts" and "we could not ask", and the log is where an operator looks first.
   */
  private report(summary: SweepSummary) {
    const counts = [
      `read ${summary.read}`,
      `written ${summary.written}`,
      `failed ${summary.failed.length}`,
      `unconfigured ${summary.unconfigured.length}`,
      `skipped ${summary.skipped}`,
      `billed ${summary.billedUsd === null ? 'unknown' : `$${summary.billedUsd.toFixed(2)}`}`,
    ].join(', ');
    if (summary.blocked) {
      this.logger.error(`social sweep: ${counts}; stopped early: ${summary.blocked.code} - ${summary.blocked.detail}`);
    } else if (summary.failed.length > 0) {
      const first = summary.failed[0]!;
      this.logger.warn(`social sweep: ${counts}; first failure: ${first.platform} ${first.code} - ${first.detail}`);
    } else {
      this.logger.log(`social sweep: ${counts}`);
    }
    // Named one per line, because this is the case that reads as silence: a platform with a grant and
    // nothing configured to read it with is not "no new posts", it is a sweep that could not ask.
    for (const platform of summary.unconfigured) {
      this.logger.error(`social sweep: ${platform} has a grant but nothing to read it with, so it was not swept`);
    }
  }

  private selectDueGrants(rows: GrantRow[], now: Date, summary: SweepSummary): GrantRow[] {
    const due: GrantRow[] = [];
    for (const row of rows) {
      const state: ProfileSyncState | null =
        row.lastOkAt === null
          ? null
          : {
              lastOkAt: new Date(row.lastOkAt),
              handleAtLastOk: row.handleAtLastOk ?? '',
              grantUpdatedAt: new Date(row.stateGrantUpdatedAt ?? row.grantUpdatedAt),
            };
      if (profileDue(state, { handle: row.handle, grantUpdatedAt: new Date(row.grantUpdatedAt) }, now)) {
        due.push(row);
      } else {
        summary.skipped += 1;
      }
    }
    return due;
  }

  private async preflightMeteredBudget(
    due: GrantRow[],
    now: Date,
    summary: SweepSummary,
  ): Promise<{ ok: true; billedUsd: number } | { ok: false }> {
    const meteredDue = due.filter((row) => this.accounts.metered(row.platform));
    if (meteredDue.length === 0) return { ok: true, billedUsd: 0 };

    const billed = await this.spend.readBilled(now);
    if (!billed.ok) {
      summary.blocked = { code: 'USAGE_UNREADABLE', detail: billed.detail };
      this.logger.error(`social sweep blocked: ${billed.detail}`);
      return { ok: false };
    }
    summary.billedUsd = billed.usd;
    this.spend.logMonthToDate(billed.usd, now);
    if (this.spend.monthlyCapUsd() === null) {
      summary.blocked = { code: 'NO_CAP', detail: 'No monthly budget is configured, so no metered call may be made' };
      this.logger.warn(`social sweep blocked: ${summary.blocked.detail}`);
      return { ok: false };
    }
    if (this.spend.worstCaseUsd() === null) {
      summary.blocked = { code: 'NO_PRICE', detail: 'The cost of one result is not configured, so a call cannot be reserved for' };
      this.logger.warn(`social sweep blocked: ${summary.blocked.detail}`);
      return { ok: false };
    }
    return { ok: true, billedUsd: billed.usd };
  }

  private async sweepSingleGrant(input: {
    row: GrantRow;
    day: string;
    now: Date;
    billedUsd: number;
    summary: SweepSummary;
  }): Promise<boolean> {
    const { row, day, now, billedUsd, summary } = input;
    const grant: AccountGrant & { accountId: string } = {
      accountId: row.accountId,
      platform: row.platform,
      externalAccountId: row.externalAccountId,
      handle: row.handle,
      accessToken: row.accessToken,
      refreshToken: row.refreshToken,
      expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt),
      scopes: row.scopes ?? [],
    };

    const slot = await this.reserveMeteredSlot(row, billedUsd, now, summary);
    if (!slot.ok) return true;

    const result = await this.accounts.collect(grant, slot.limits);
    summary.read += 1;

    if (!result.ok) {
      await this.recordGrantFailure({ grant, result, reservationId: slot.reservationId, summary });
      return false;
    }

    await this.recordGrantSuccess({ grant, row, result, day, now, reservationId: slot.reservationId });
    summary.written += 1;
    return false;
  }

  private async reserveMeteredSlot(
    row: GrantRow,
    billedUsd: number,
    now: Date,
    summary: SweepSummary,
  ): Promise<{ ok: true; limits?: PullLimits; reservationId: string | null } | { ok: false }> {
    if (!this.accounts.metered(row.platform)) return { ok: true, reservationId: null };
    const worstCase = this.spend.worstCaseUsd();
    if (worstCase === null) {
      summary.blocked = { code: 'NO_PRICE', detail: 'The cost of one result is not configured, so a call cannot be reserved for' };
      return { ok: false };
    }
    const reserved = await this.spend.reserve({ dispatchId: randomUUID(), reservedUsd: worstCase, billedUsd, now });
    if (!reserved.ok) {
      summary.blocked = { code: reserved.code, detail: reserved.detail };
      this.logger.warn(`social sweep stopped at ${row.accountId}: ${reserved.detail}`);
      return { ok: false };
    }
    return {
      ok: true,
      limits: { maxItems: this.spend.maxResultsPerCall(), maxTotalChargeUsd: worstCase },
      reservationId: reserved.id,
    };
  }

  private async recordGrantFailure(input: {
    grant: AccountGrant & { accountId: string };
    result: Extract<Awaited<ReturnType<AccountCollectorService['collect']>>, { ok: false }>;
    reservationId: string | null;
    summary: SweepSummary;
  }) {
    const { grant, result, reservationId, summary } = input;
    if (result.failure.code === 'NOT_CONFIGURED' && !summary.unconfigured.includes(result.platform)) {
      summary.unconfigured.push(result.platform);
    }
    summary.failed.push({
      platform: result.platform,
      accountId: grant.accountId,
      code: result.failure.code,
      detail: result.failure.detail,
    });
    if (reservationId) {
      await this.spend.close(reservationId, FREE_FAILURES.has(result.failure.code) ? 'released' : 'unknown', result.failure.code);
    }
    await this.db.execute(sql`
      insert into social_fetch_log (account_id, platform, ok, failure_code, failure_detail, fetched_at)
      values (${grant.accountId}::uuid, ${result.platform}, false, ${result.failure.code}, ${result.failure.detail}, now())
    `);
  }

  private async recordGrantSuccess(input: {
    grant: AccountGrant & { accountId: string };
    row: GrantRow;
    result: Extract<Awaited<ReturnType<AccountCollectorService['collect']>>, { ok: true }>;
    day: string;
    now: Date;
    reservationId: string | null;
  }) {
    const { grant, row, result, day, now, reservationId } = input;
    const { reading } = result;
    await this.db.execute(sql`
      insert into metric_snapshots (account_id, day, followers, avg_views, avg_likes, avg_comments, source)
      values (${grant.accountId}::uuid, ${day}::date, ${reading.followers}, ${reading.avgViews}, ${reading.avgLikes}, ${reading.avgComments}, 'MEASURED')
      on conflict (account_id, day) do update set
        followers = excluded.followers,
        avg_views = excluded.avg_views,
        avg_likes = excluded.avg_likes,
        avg_comments = excluded.avg_comments,
        source = 'MEASURED'
    `);
    await this.db.execute(sql`
      insert into social_fetch_log (account_id, platform, strategy, ok, fetched_at, raw, pool, scraping_account_id, items, duration_ms)
      values (
        ${grant.accountId}::uuid,
        ${result.platform},
        ${result.provenance?.strategy ?? null},
        true,
        ${result.provenance?.fetchedAt ?? new Date()},
        ${result.provenance?.raw === undefined ? null : JSON.stringify(result.provenance.raw)}::jsonb,
        ${result.provenance?.pool ?? null},
        ${result.provenance?.scrapingAccountId ?? null}::uuid,
        ${result.provenance?.items ?? null},
        ${result.provenance?.durationMs ?? null}
      )
    `);
    if (reading.followers !== null) {
      await this.db.execute(sql`update influencer_accounts set followers = ${reading.followers} where id = ${grant.accountId}::uuid`);
    }
    if (reading.avatarUrl !== null) {
      await this.db.execute(sql`update influencer_accounts set avatar_url = ${reading.avatarUrl} where id = ${grant.accountId}::uuid`);
    }
    await this.recordSyncState(grant.accountId, now, grant.handle, new Date(row.grantUpdatedAt));
    if (reservationId) await this.spend.close(reservationId, 'spent');
  }

  /** Every grant, with whatever the cadence knows about its last successful read. */
  private async loadGrants(): Promise<GrantRow[]> {
    const { rows } = (await this.db.execute(sql`
      select g.account_id as "accountId", g.platform, g.external_account_id as "externalAccountId",
        g.access_token as "accessToken", g.refresh_token as "refreshToken", g.expires_at as "expiresAt",
        g.scopes, a.handle, g.updated_at as "grantUpdatedAt",
        s.last_ok_at as "lastOkAt", s.handle_at_last_ok as "handleAtLastOk",
        s.grant_updated_at as "stateGrantUpdatedAt"
      from social_grants g
      join influencer_accounts a on a.id = g.account_id
      left join social_profile_sync_state s on s.account_id = g.account_id
      order by g.account_id
    `)) as unknown as { rows: GrantRow[] };
    return rows;
  }

  /** One row per account, replaced on every successful read: the clock the cadence reads. */
  private async recordSyncState(accountId: string, at: Date, handle: string, grantUpdatedAt: Date): Promise<void> {
    await this.db.execute(sql`
      insert into social_profile_sync_state (account_id, last_ok_at, handle_at_last_ok, grant_updated_at)
      values (${accountId}::uuid, ${at}, ${handle}, ${grantUpdatedAt})
      on conflict (account_id) do update set
        last_ok_at = excluded.last_ok_at,
        handle_at_last_ok = excluded.handle_at_last_ok,
        grant_updated_at = excluded.grant_updated_at
    `);
  }
}
