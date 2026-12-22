import { describe, expect, it } from 'vitest';
import { accountFactsOf, factsRead, verificationState } from '../src/modules/influencers/account-facts.js';

/**
 * WORK.md items 33-34: what a screen may say about an account nobody has read.
 *
 * The failure these pin is quiet: a nullable column rendered as a number, and a badge nobody asked about rendered as
 * "not verified". Both are claims the platform never made, and the second is the one a brand would act on.
 */
const unread = {
  following: null,
  postsCount: null,
  accountBio: null,
  isVerified: null,
  isVisible: null,
  averageViews: null,
  factsReadAt: null,
};

describe('an account nobody has read', () => {
  it('answers absent for every number, never zero', () => {
    const facts = accountFactsOf(unread);
    expect(facts.following).toBeNull();
    expect(facts.postsCount).toBeNull();
    expect(facts.averageViews).toBeNull();
    // Not zero, and not a dash: null is the absence of a reading, and zero is a reading.
    expect(facts.following).not.toBe(0);
    expect(factsRead(facts)).toBe(false);
  });

  it('says nothing about verification rather than saying it is not verified', () => {
    expect(verificationState(null)).toBe('NOT_READ');
    // The two that are ours to assert.
    expect(verificationState(true)).toBe('VERIFIED');
    expect(verificationState(false)).toBe('NOT_VERIFIED');
    // The whole point: a default of false would put "not verified" on every account nobody has read.
    expect(verificationState(null)).not.toBe('NOT_VERIFIED');
  });

  it('tells a read that carried nothing from a read that never happened', () => {
    const readButSilent = accountFactsOf({ ...unread, factsReadAt: new Date('2026-12-22T09:00:00Z') });
    expect(factsRead(readButSilent)).toBe(true);
    // The badge is still null, because the platform said nothing - and the read time is what distinguishes that from
    // an account nobody asked about.
    expect(readButSilent.isVerified).toBeNull();
    expect(verificationState(readButSilent.isVerified)).toBe('NOT_READ');
  });

  it('keeps an empty bio apart from a bio nobody read', () => {
    const empty = accountFactsOf({ ...unread, accountBio: '', factsReadAt: new Date() });
    const never = accountFactsOf(unread);
    expect(empty.bio).toBe('');
    expect(never.bio).toBeNull();
    expect(empty.bio).not.toBe(never.bio);
  });
});
