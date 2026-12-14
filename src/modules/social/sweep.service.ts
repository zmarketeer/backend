import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Db } from '../../db/db.js';
import { AccountCollectorService } from './account-collector.service.js';
import type { AccountGrant, SocialPlatform } from './platform.js';

export type SweepSummary = {
  /** Grants the sweep read, whatever the outcome. */
  read: number;
  /** Accounts whose numbers were written. */
  written: number;
  /** Grants that produced no numbers, with the reason the adapter gave. */
  failed: { platform: SocialPlatform; accountId: string; code: string; detail: string }[];
  /** Platforms that have a grant but no configured adapter, named rather than silently skipped. */
  unconfigured: SocialPlatform[];
};

/**
 * The daily read of every account that has a grant.
 *
 * One place knows how a reading becomes a row: today's metric snapshot is upserted and the account's
 * own follower count and avatar are updated, because those two are what a card draws without waiting
 * for the chart. Everything platform-specific stays in the adapters, so this service never learns a
 * platform's name.
 *
 * A grant that fails is recorded in the summary and never stops the sweep: one expired token must not
 * blank a whole day's numbers for everyone else.
 */
@Injectable()
export class SocialSweepService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly accounts: AccountCollectorService,
  ) {}

  async run(now = new Date()): Promise<SweepSummary> {
    const { rows: grantsRead } = (await this.db.execute(sql`
      select g.account_id as "accountId", g.platform, g.external_account_id as "externalAccountId",
        g.access_token as "accessToken", g.refresh_token as "refreshToken", g.expires_at as "expiresAt",
        g.scopes, a.handle
      from social_grants g
      join influencer_accounts a on a.id = g.account_id
      order by g.account_id
    `)) as unknown as {
      rows: {
        accountId: string;
        platform: SocialPlatform;
        externalAccountId: string;
        accessToken: string;
        refreshToken: string | null;
        expiresAt: Date | string | null;
        scopes: string[];
        handle: string;
      }[];
    };

    const grants: (AccountGrant & { accountId: string })[] = grantsRead.map((row) => ({
      accountId: row.accountId,
      platform: row.platform,
      externalAccountId: row.externalAccountId,
      handle: row.handle,
      accessToken: row.accessToken,
      refreshToken: row.refreshToken,
      expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt),
      scopes: row.scopes ?? [],
    }));

    const results = await this.accounts.collectAll(grants);
    const day = now.toISOString().slice(0, 10);
    const summary: SweepSummary = { read: grants.length, written: 0, failed: [], unconfigured: [] };

    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      const grant = grants[index]!;
      if (!result.ok) {
        if (result.failure.code === 'NOT_CONFIGURED' && !summary.unconfigured.includes(result.platform)) {
          summary.unconfigured.push(result.platform);
        }
        summary.failed.push({
          platform: result.platform,
          accountId: grant.accountId,
          code: result.failure.code,
          detail: result.failure.detail,
        });
        // The failure is recorded with the time it happened, so a card can say "not measured" and name
        // the reason instead of showing a gap nobody can explain later.
        await this.db.execute(sql`
          insert into social_fetch_log (account_id, platform, ok, failure_code, failure_detail, fetched_at)
          values (${grant.accountId}::uuid, ${result.platform}, false, ${result.failure.code}, ${result.failure.detail}, now())
        `);
        continue;
      }
      const reading = result.reading;
      // The snapshot is the chart's row: one per account per day, replaced when the same day is read
      // twice, so a re-run corrects the day rather than adding a second point to it.
      // A null follower count stays null: it used to be written as 0, which put a real-looking number on
      // the chart for a reading the platform never published.
      await this.db.execute(sql`
        insert into metric_snapshots (account_id, day, followers, avg_views, avg_likes, avg_comments)
        values (${grant.accountId}::uuid, ${day}::date, ${reading.followers}, ${reading.avgViews}, ${reading.avgLikes}, ${reading.avgComments})
        on conflict (account_id, day) do update set
          followers = excluded.followers,
          avg_views = excluded.avg_views,
          avg_likes = excluded.avg_likes,
          avg_comments = excluded.avg_comments
      `);
      // The pull itself, with the provider's own item kept whole: this is what makes the stored number
      // traceable back to the answer that produced it.
      await this.db.execute(sql`
        insert into social_fetch_log (account_id, platform, strategy, ok, fetched_at, raw)
        values (
          ${grant.accountId}::uuid,
          ${result.platform},
          ${result.provenance?.strategy ?? null},
          true,
          ${result.provenance?.fetchedAt ?? new Date()},
          ${result.provenance?.raw === undefined ? null : JSON.stringify(result.provenance.raw)}::jsonb
        )
      `);
      // The account row carries the two numbers a card draws without the chart. A null reading leaves
      // the stored value alone: the platform did not publish it, which is not the same as zero.
      if (reading.followers !== null) {
        await this.db.execute(sql`update influencer_accounts set followers = ${reading.followers} where id = ${grant.accountId}::uuid`);
      }
      if (reading.avatarUrl !== null) {
        await this.db.execute(sql`update influencer_accounts set avatar_url = ${reading.avatarUrl} where id = ${grant.accountId}::uuid`);
      }
      summary.written += 1;
    }
    return summary;
  }
}
