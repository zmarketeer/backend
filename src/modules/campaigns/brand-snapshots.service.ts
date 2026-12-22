import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { ProviderOrchestrator } from '../social/providers/provider-orchestrator.service.js';
import { ProviderRegistryService } from '../social/providers/provider-registry.service.js';

export type SnapshotKind = 'BEFORE' | 'AFTER';

export type SnapshotOutcome =
  | { written: true; kind: SnapshotKind; followers: number; platforms: string[]; accountIds: string[] }
  | { written: false; kind: SnapshotKind; reason: 'NO_ACCOUNTS' | 'NO_PROVIDER' | 'INCOMPLETE' | 'NO_NUMBER'; detail: string };

/**
 * The brand's follower count at a campaign's two ends (WORK.md item 25).
 *
 * A campaign's growth is the difference between the brand's followers when it went live and when it closed, and
 * the console already draws that from `brand_snapshots` - one BEFORE row and one AFTER row per campaign. The
 * table existed and nothing wrote to it; this is the writer.
 *
 * Three rules, all of them about not writing a number that looks like a measurement when it is not one:
 *
 * 1. **The read goes through the same orchestrator and the same registry as the influencer reads.** Not a second
 *    fetch client: one registration serves both, which is the reconciliation #542 made and the only way the two
 *    ends cannot disagree about the same account.
 * 2. **A platform with no registered provider is excluded, not waited for.** Waiting for a provider that does not
 *    exist would mean a brand on three platforms never gets a row at all; excluding it means the row says what
 *    this deployment could see. An account on a platform that *is* registered and did not answer is different:
 *    that is a failure, and nothing is written.
 * 3. **No row rather than a null row.** The console filters out snapshots with a null follower count, so writing
 *    one would be plumbing that shows nothing - and an empty block with no reason is the same failure as a wrong
 *    number, just quieter.
 */
@Injectable()
export class BrandSnapshotsService {
  private readonly logger = new Logger(BrandSnapshotsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly profiles: ProviderOrchestrator,
    private readonly registry: ProviderRegistryService,
  ) {}

  /**
   * Captures one end of a campaign. Never throws: a campaign's status change must not fail because a social read
   * did, and the caller is a transition that has already committed.
   */
  async capture(campaignId: string, kind: SnapshotKind): Promise<SnapshotOutcome> {
    try {
      return await this.captureOrExplain(campaignId, kind);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.warn(`brand snapshot ${kind} for ${campaignId} failed: ${detail}`);
      return { written: false, kind, reason: 'NO_NUMBER', detail };
    }
  }

  private async captureOrExplain(campaignId: string, kind: SnapshotKind): Promise<SnapshotOutcome> {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id, brandId: schema.campaigns.brandId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (!campaign) return { written: false, kind, reason: 'NO_ACCOUNTS', detail: 'campaign not found' };

    const [brand] = await this.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, campaign.brandId));
    if (!brand) return { written: false, kind, reason: 'NO_ACCOUNTS', detail: 'brand not found' };

    const accounts = await this.db
      .select({ id: schema.organizationAccounts.id, platform: schema.organizationAccounts.platform, handle: schema.organizationAccounts.handle })
      .from(schema.organizationAccounts)
      .where(eq(schema.organizationAccounts.organizationId, brand.organizationId));
    if (!accounts.length) return { written: false, kind, reason: 'NO_ACCOUNTS', detail: 'the organization publishes nowhere' };

    // Rule 2: a platform nothing can read is not an account that failed to answer.
    const readable = accounts.filter((account) => this.registry.providersFor(account.platform, 'PROFILE').length > 0);
    if (!readable.length) {
      return { written: false, kind, reason: 'NO_PROVIDER', detail: `${accounts.length} account(s) on platforms with no registered provider` };
    }

    const answered: { id: string; platform: string; followers: number }[] = [];
    const failed: string[] = [];
    for (const account of readable) {
      const outcome = await this.profiles.profile(account.platform, account.handle);
      if (!outcome.ok) {
        failed.push(`${account.platform}:${outcome.refusal.type}`);
        continue;
      }
      if (outcome.value.followers === null) {
        failed.push(`${account.platform}:NO_FOLLOWERS`);
        continue;
      }
      answered.push({ id: account.id, platform: account.platform, followers: outcome.value.followers });
    }

    // Rule 2, second half: a platform that is registered and did not answer leaves the total short, and a short
    // total that looks complete is worse than no row.
    if (failed.length) {
      return { written: false, kind, reason: 'INCOMPLETE', detail: failed.join(', ') };
    }
    if (!answered.length) return { written: false, kind, reason: 'NO_NUMBER', detail: 'no readable account answered with a follower count' };

    const followers = answered.reduce((total, account) => total + account.followers, 0);
    // The set is stored with the total: a snapshot that does not say what it added up cannot be compared with
    // another one, and a comparison across two different sets reports our coverage growing as the brand's.
    const accountIds = answered.map((account) => account.id).sort();
    await this.db.insert(schema.brandSnapshots).values({ campaignId, kind, followers, accountIds, capturedAt: new Date() });
    const platforms = answered.map((account) => account.platform);
    this.logger.log(`brand snapshot ${kind} for ${campaignId}: ${followers} across ${platforms.join(', ')}`);
    return { written: true, kind, followers, platforms, accountIds };
  }
}
