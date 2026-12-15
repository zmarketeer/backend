/**
 * How often one influencer's profile is worth reading again.
 *
 * WORK.md item 21 asks for a profile read every fifteen days, and the sweep used to read every grant
 * every day: a metered provider charges per result, so a daily read of an unchanged profile buys the
 * same numbers again at full price. The cadence is a rule about the account, not about the provider,
 * which is why it lives here as a plain predicate rather than inside the sweep's SQL.
 *
 * Two things outrank the clock, and both are local facts this deployment already holds: a handle that
 * differs from the one the last successful read stored (the influencer renamed, so the old reading is
 * about a different profile), and a grant that was updated after that read (the token was reissued or
 * the account was reconnected, which is a deliberate act and not a schedule). Nothing here claims to
 * know whether the profile changed on the platform: we cannot see that without paying to look.
 */

/** The cadence WORK.md item 21 sets: one profile read per account per fifteen days. */
export const PROFILE_SYNC_INTERVAL_DAYS = 15;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The last successful read of one account, as the sweep stores it. */
export type ProfileSyncState = {
  /** When the profile last answered with numbers. A failed read never advances this. */
  lastOkAt: Date;
  /** The handle that read was made against, so a rename is visible without asking the provider. */
  handleAtLastOk: string;
  /** The grant's own updated_at at the moment of that read, so a reissued token is visible. */
  grantUpdatedAt: Date;
};

/** The account as it stands right now, from rows this deployment owns. */
export type ProfileCandidate = {
  handle: string;
  grantUpdatedAt: Date;
};

/** The handle without its at-sign and in one case: `@Ahmed` and `ahmed` are one profile. */
export function normaliseHandle(handle: string): string {
  return handle.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Whether this account is due a profile read.
 *
 * An account that was never read is due: no state means nothing was ever measured, which is not the
 * same as measured recently. Everything else waits for the clock, a rename, or a reissued grant.
 */
export function profileDue(
  state: ProfileSyncState | null,
  candidate: ProfileCandidate,
  now: Date,
  intervalDays: number = PROFILE_SYNC_INTERVAL_DAYS,
): boolean {
  if (!state) return true;
  if (normaliseHandle(candidate.handle) !== normaliseHandle(state.handleAtLastOk)) return true;
  if (candidate.grantUpdatedAt.getTime() > state.grantUpdatedAt.getTime()) return true;
  const elapsed = now.getTime() - state.lastOkAt.getTime();
  // A last read in the future (a clock that moved backwards) is treated as due rather than trusted:
  // waiting out a negative interval would silently stop reading the account.
  if (elapsed < 0) return true;
  return elapsed >= intervalDays * DAY_MS;
}
