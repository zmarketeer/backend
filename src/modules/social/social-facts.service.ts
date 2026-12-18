import { Inject, Injectable } from '@nestjs/common';
import { and, eq, lte, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { DEFAULT_FRESHNESS_SECONDS, type Capability, type Platform } from './capabilities.js';

/**
 * The facts the collectors have already learned, and when they stop being worth believing.
 *
 * This is the half of capability-first that saves the quota. A fact is keyed by what it is -
 * `(platform, handle, capability)` - so a caller asking for a profile does not care whether it arrived
 * from a search hit, a profile call, or a call made for something else an hour ago. Fresh row: answered
 * from Postgres, no request, no quota. Stale or absent: the provider is asked, and what comes back is
 * stored under the same key whatever endpoint produced it.
 *
 * Two rules the callers rely on:
 *
 * - A stale fact is not deleted on read. It stays until it is replaced, so a provider that fails leaves
 *   the last known answer in place rather than emptying the cache; the caller decides whether an old
 *   answer is better than none.
 * - Writes are upserts on the key. Two workers that both had to fetch the same fact end up with one row,
 *   and the later write wins, because both are answers to the same question and the newer one is the one
 *   that was paid for most recently.
 */
@Injectable()
export class SocialFactsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Normalises a handle once, here: `@Nike` and `nike` are one account and must be one row. */
  private static handleKey(handle: string): string {
    return handle.trim().replace(/^@+/, '').toLowerCase();
  }

  /**
   * The stored fact, if it is still fresh.
   *
   * Returns null for both "never learned" and "learned too long ago" on purpose: a caller that has to
   * distinguish those two reads `peek` instead, and the difference only matters when it is about to spend
   * a request on the answer.
   */
  async get<T>(platform: Platform, handle: string, capability: Capability, now = new Date()): Promise<T | null> {
    const row = await this.row(platform, handle, capability);
    if (!row) return null;
    if (new Date(row.expiresAt).getTime() <= now.getTime()) return null;
    return row.payload as T;
  }

  /** The stored fact whatever its age, for a caller that would rather show yesterday's number than none. */
  async peek<T>(platform: Platform, handle: string, capability: Capability): Promise<{ payload: T; learnedAt: Date; expiresAt: Date } | null> {
    const row = await this.row(platform, handle, capability);
    if (!row) return null;
    return { payload: row.payload as T, learnedAt: new Date(row.learnedAt), expiresAt: new Date(row.expiresAt) };
  }

  /**
   * Stores what a provider answered, and says how long it should be believed.
   *
   * `provider` is provenance, not routing: it answers "who told us this" on a screen, and lets a fact
   * learned through one provider be recognised as already known by another.
   */
  async put(
    platform: Platform,
    handle: string,
    capability: Capability,
    payload: unknown,
    options: { provider?: string; freshnessSeconds?: number; now?: Date } = {},
  ): Promise<{ learnedAt: Date; expiresAt: Date }> {
    const now = options.now ?? new Date();
    const seconds = options.freshnessSeconds ?? DEFAULT_FRESHNESS_SECONDS[capability];
    const expiresAt = new Date(now.getTime() + seconds * 1000);
    const key = SocialFactsService.handleKey(handle);
    await this.db
      .insert(schema.socialFacts)
      .values({
        platform,
        handle: key,
        capability,
        payload: payload as never,
        provider: options.provider ?? null,
        learnedAt: now,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [schema.socialFacts.platform, schema.socialFacts.handle, schema.socialFacts.capability],
        set: { payload: payload as never, provider: options.provider ?? null, learnedAt: now, expiresAt },
      });
    return { learnedAt: now, expiresAt };
  }

  /**
   * A fresh fact, or the loader's answer stored under the same key.
   *
   * This is the shape every caller should use, because it is the only one that cannot accidentally pay
   * twice: the cache is consulted before the loader, and a loader that throws leaves the old row exactly
   * where it was. The `source` in the result is what a test asserts on to prove the second read made no
   * call.
   */
  async readThrough<T>(
    platform: Platform,
    handle: string,
    capability: Capability,
    load: () => Promise<T>,
    options: { provider?: string; freshnessSeconds?: number; now?: Date } = {},
  ): Promise<{ payload: T; source: 'cache' | 'provider'; learnedAt: Date | null }> {
    const cached = await this.get<T>(platform, handle, capability, options.now);
    if (cached !== null) return { payload: cached, source: 'cache', learnedAt: null };
    const payload = await load();
    const stored = await this.put(platform, handle, capability, payload, options);
    return { payload, source: 'provider', learnedAt: stored.learnedAt };
  }

  /** Drops a fact, for when the caller knows the answer is wrong rather than merely old. */
  async forget(platform: Platform, handle: string, capability: Capability): Promise<boolean> {
    const { rowCount } = (await this.db.execute(sql`
      delete from social_facts
      where platform = ${platform} and handle = ${SocialFactsService.handleKey(handle)} and capability = ${capability}
    `)) as unknown as { rowCount: number | null };
    return (rowCount ?? 0) > 0;
  }

  /** The facts that have gone stale, so a sweep can refresh them in one pass instead of one handle at a time. */
  async stale(limit: number, now = new Date()): Promise<{ platform: string; handle: string; capability: Capability }[]> {
    const rows = await this.db
      .select({ platform: schema.socialFacts.platform, handle: schema.socialFacts.handle, capability: schema.socialFacts.capability })
      .from(schema.socialFacts)
      .where(lte(schema.socialFacts.expiresAt, now))
      .limit(limit);
    return rows.map((row) => ({ platform: row.platform, handle: row.handle, capability: row.capability as Capability }));
  }

  private async row(platform: Platform, handle: string, capability: Capability) {
    const rows = await this.db
      .select()
      .from(schema.socialFacts)
      .where(
        and(
          eq(schema.socialFacts.platform, platform),
          eq(schema.socialFacts.handle, SocialFactsService.handleKey(handle)),
          eq(schema.socialFacts.capability, capability),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }
}
