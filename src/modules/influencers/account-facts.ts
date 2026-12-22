/**
 * What a read may say about an account's own facts, and the one place "not read" is decided (WORK.md items 33-34).
 *
 * Every fact on the account row is nullable and **null means nobody asked**. A follower count of zero is a fact; an
 * account nobody has read is the absence of one, and only the first belongs in a number. The badge is the sharp case:
 *
 *   true      the platform answered and it is verified
 *   false     the platform answered and it is not verified - ours to assert
 *   null      nobody asked - not ours to assert, so a screen says nothing about verification rather than implying a
 *             check that came back negative
 *
 * That is why the verification state is a three-valued function rather than a boolean with a default: a default of
 * false would put "not verified" on every account nobody has read, which is the quiet form of the drift this block
 * exists to stop.
 */
export type AccountFacts = {
  following: number | null;
  postsCount: number | null;
  /** Empty string is a bio the platform answered with nothing; null is one nobody read. */
  bio: string | null;
  isVerified: boolean | null;
  isVisible: boolean | null;
  averageViews: number | null;
  /** Null when no read has touched this account, which is what makes the nulls above readable. */
  readAt: Date | null;
};

/** The subset of the account row this reads, so a caller cannot pass something else by accident. */
export type AccountFactsRow = {
  following: number | null;
  postsCount: number | null;
  accountBio: string | null;
  isVerified: boolean | null;
  isVisible: boolean | null;
  averageViews: number | null;
  factsReadAt: Date | null;
};

export function accountFactsOf(row: AccountFactsRow): AccountFacts {
  return {
    following: row.following,
    postsCount: row.postsCount,
    bio: row.accountBio,
    isVerified: row.isVerified,
    isVisible: row.isVisible,
    averageViews: row.averageViews,
    readAt: row.factsReadAt,
  };
}

/** The three answers a badge can have. `NOT_READ` is the one a screen must not turn into a claim. */
export type VerificationState = 'VERIFIED' | 'NOT_VERIFIED' | 'NOT_READ';

export function verificationState(isVerified: boolean | null): VerificationState {
  if (isVerified === null) return 'NOT_READ';
  return isVerified ? 'VERIFIED' : 'NOT_VERIFIED';
}

/**
 * Whether a fact has ever been read for this account.
 *
 * A row with a read time and a null badge means the read happened and the platform did not say; a row with no read
 * time means nothing has asked. Both are null in the column, and only this tells them apart on a screen that wants to
 * say «مش متقرأ لسه» versus nothing at all.
 */
export function factsRead(account: Pick<AccountFacts, 'readAt'>): boolean {
  return account.readAt !== null;
}
