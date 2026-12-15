/**
 * The seam between a collector and whatever holds the scraping accounts.
 *
 * A collector knows what job it is doing, not which account should pay for it: the profile sync asks for
 * the pools that can read a profile, the post collector asks for the pools that can read posts, and the
 * resolver decides which account answers. Keeping that as an interface rather than a query is what lets
 * the failure behaviour be written and tested before the tables exist, and it is also what stops a
 * collector growing a second opinion about ceilings, rests or priority.
 *
 * Two rules live here rather than in an implementation, because they are the behaviour and not the
 * storage:
 *
 * 1. A job names an ordered list of pools, and the first pool with a usable account answers. That is
 *    how a job fails over to another provider - as configuration, not as a schema change - while every
 *    individual call is still shaped by exactly one provider.
 * 2. A pool never borrows. If none of its own accounts can answer, the job fails with the pools it tried
 *    and the reason each one could not, because "apify was resting" and "rapidapi had no account" are
 *    two different things to fix and a bare "no account" tells nobody which.
 *
 * Money is not decided here: the global monthly ceiling and the pool's own cap are reserved before a
 * lease is asked for, so a call this resolver hands out has already been paid for on paper.
 */

/** Why one pool could not answer. Each one is a different thing to fix, so each one is its own code. */
export type PoolFailureCode =
  /** The name is not a configured pool. */
  | 'NO_POOL'
  /** The pool exists and is switched off. */
  | 'POOL_DISABLED'
  /** The pool is enabled and has no member account that is itself enabled. */
  | 'NO_ACCOUNT'
  /** Every member account is in cooldown after a refusal, with the reason recorded per account. */
  | 'ALL_RESTING'
  /** Every member account has spent its own call allowance for the hour or the month. */
  | 'ALL_AT_CEILING'
  /** The pool's own monthly dollar cap is reached, so no call may be dispatched from it. */
  | 'OVER_POOL_CAP'
  /** The accounts exist and cannot be opened: the sealing key is missing or was changed. */
  | 'CREDENTIAL_UNREADABLE';

/** The words a person reads for each code, used wherever a failure is composed for a report or a screen. */
export const POOL_FAILURE_WORDS: Record<PoolFailureCode, string> = {
  NO_POOL: 'is not a configured pool',
  POOL_DISABLED: 'is switched off',
  NO_ACCOUNT: 'has no enabled account',
  ALL_RESTING: 'is resting after a refusal',
  ALL_AT_CEILING: 'is at its call ceiling',
  OVER_POOL_CAP: 'is over its monthly cap',
  CREDENTIAL_UNREADABLE: 'cannot open its credentials',
};

/** One pool that was tried, and why it did not answer. */
export type PoolAttempt = { pool: string; code: PoolFailureCode; detail: string };

/** What a collector receives when a pool answers: the account, the pool it came from, and the secret. */
export type PoolLease = {
  pool: string;
  accountId: string;
  provider: string;
  secret: string;
};

export type PoolAcquireResult =
  | { ok: true; lease: PoolLease }
  | {
      ok: false;
      code: 'NO_ACCOUNT_AVAILABLE';
      /** Every pool that was tried, in the order it was tried, with its own reason. */
      attempts: PoolAttempt[];
      /** The same thing in one line, for a stored failure reason or a log entry. */
      detail: string;
    };

/** What one pool says when it cannot answer. */
export type PoolAnswer = { ok: true; lease: PoolLease } | { ok: false; code: PoolFailureCode; detail: string };

/**
 * The resolver a collector talks to.
 *
 * The report methods exist because a refusal is knowledge about the account, not about the call: a 429 or
 * a rejected credential must rest that account for every job that could have used it, which is why the
 * reports take an account id and not a pool.
 */
export interface ScrapingPoolResolver {
  /** The account a named job should spend. The job's ordered pool list is data, not this caller's business. */
  acquire(job: string, now?: Date): Promise<PoolAcquireResult>;
  reportRateLimited(accountId: string, retryAfterSeconds: number | null, detail?: string, now?: Date): Promise<Date>;
  reportAuthRejected(accountId: string, detail: string, now?: Date): Promise<Date>;
  reportFailure(accountId: string, code: string, now?: Date): Promise<void>;
  reportOk(accountId: string, now?: Date): Promise<void>;
}

/**
 * Walks the pools in the order the job named them and returns the first lease, or every reason it has.
 *
 * The implementation below the interface supplies one `attempt` per pool; this function owns the order,
 * the stopping rule, and the shape of the failure. It is pure apart from the attempt itself, so the
 * behaviour that matters - ordered failover and a complete account of what was tried - is testable
 * without a database.
 */
export async function resolveAcrossPools(
  pools: readonly string[],
  attempt: (pool: string) => Promise<PoolAnswer>,
): Promise<PoolAcquireResult> {
  const attempts: PoolAttempt[] = [];
  for (const pool of pools) {
    const answer = await attempt(pool);
    if (answer.ok) return answer;
    attempts.push({ pool, code: answer.code, detail: answer.detail });
  }
  return { ok: false, code: 'NO_ACCOUNT_AVAILABLE', attempts, detail: describeAttempts(pools, attempts) };
}

/**
 * One line naming what was tried and why it did not work.
 *
 * A job that fails after two pools says both: "apify was resting" and "rapidapi had no account" are
 * different problems with different fixes, and a message that keeps only the last one sends whoever
 * reads it to the wrong place.
 */
export function describeAttempts(pools: readonly string[], attempts: readonly PoolAttempt[]): string {
  if (pools.length === 0) return 'No scraping pool was named, so no account could be chosen';
  if (attempts.length === 0) return `No account available: tried ${pools.join(', ')}`;
  const parts = attempts.map((entry) => `${entry.pool} ${POOL_FAILURE_WORDS[entry.code]}`);
  return `No account available: ${parts.join('; ')}`;
}
