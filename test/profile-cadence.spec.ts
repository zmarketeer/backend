import { describe, expect, it } from 'vitest';
import { PROFILE_SYNC_INTERVAL_DAYS, normaliseHandle, profileDue } from '../src/modules/social/profile-cadence.js';

/**
 * The fifteen-day clock, on its own.
 *
 * The sweep's own spec reads real rows; this one decides the rule, because the rule is where the money
 * is: every day shaved off the interval is a metered read of a profile that did not change.
 */
const now = new Date('2026-12-15T08:00:00.000Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

const candidate = { handle: 'ahmed', grantUpdatedAt: daysAgo(30) };
const stateReadDaysAgo = (days: number) => ({
  lastOkAt: daysAgo(days),
  handleAtLastOk: 'ahmed',
  grantUpdatedAt: daysAgo(30),
});

describe('the profile cadence', () => {
  it('reads an account that has never been read', () => {
    expect(profileDue(null, candidate, now)).toBe(true);
  });

  it('leaves an account alone inside the fifteen days', () => {
    expect(PROFILE_SYNC_INTERVAL_DAYS).toBe(15);
    expect(profileDue(stateReadDaysAgo(14), candidate, now)).toBe(false);
  });

  it('reads it again once the fifteen days are up', () => {
    expect(profileDue(stateReadDaysAgo(15), candidate, now)).toBe(true);
    expect(profileDue(stateReadDaysAgo(40), candidate, now)).toBe(true);
  });

  it('reads again when the handle changed, however recent the read was', () => {
    // A rename means the stored numbers belong to a different profile, so the clock does not get a vote.
    expect(profileDue(stateReadDaysAgo(1), { ...candidate, handle: 'ahmed.new' }, now)).toBe(true);
  });

  it('treats @Ahmed and ahmed as the same profile', () => {
    expect(normaliseHandle('@Ahmed')).toBe('ahmed');
    expect(profileDue(stateReadDaysAgo(1), { ...candidate, handle: '@AHMED' }, now)).toBe(false);
  });

  it('reads again when the grant was reissued after the last read', () => {
    // A reissued token is a deliberate act, not a schedule: the account was reconnected, so it is read.
    expect(profileDue(stateReadDaysAgo(1), { ...candidate, grantUpdatedAt: daysAgo(0) }, now)).toBe(true);
  });

  it('does not trust a last read that is in the future', () => {
    // A clock that moved backwards would otherwise silence the account until the timestamps caught up.
    expect(profileDue({ ...stateReadDaysAgo(0), lastOkAt: new Date(now.getTime() + 86_400_000) }, candidate, now)).toBe(true);
  });
});
