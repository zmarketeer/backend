import { endOfDayOn, todayInOperatingZone } from '../../common/local-day.js';

/**
 * When an invitation stops being answerable, in one place.
 *
 * There used to be two answers. An invitation's `expiresAt` was capped by the campaign's *start day*, so a brand
 * that set its deadline to 25 December was shown 25 December while the row expired at midnight on the 19th; and
 * the sweep expired a pending row on either clock while `acceptInvitation` refused on the deadline alone, so the
 * two disagreed about which date was the rule. The sweep won because it writes, and a person lost the invitation
 * to a date nobody set.
 *
 * The rule, as the card states it: **an invitation's expiry follows the deadline the brand set.** The campaign
 * start is a reason a visit cannot be booked, not a reason an offer cannot be answered. The invitation's own
 * lifespan (`defaultValidityHours`) still caps it - an invitation is not open forever - so the expiry is the
 * earlier of the two.
 */
export function invitationExpiresAt(input: {
  now: Date;
  /** The lifespan asked for on this invitation, when one was asked for. It is a deliberate choice, so it wins. */
  explicitValidityHours?: number | null;
  /** The platform's default lifespan, used only when the campaign has no deadline to follow. */
  defaultValidityHours: number;
  /** The campaign's deadline for accepting an invitation: a calendar day in the operating zone, or null. */
  invitationDeadline: string | null;
  countryCode: string | null | undefined;
}): Date {
  const hours = input.explicitValidityHours ?? null;
  if (hours !== null) return new Date(input.now.getTime() + hours * 3_600_000);
  // No deadline to follow: the invitation stands for the platform's default lifespan and no longer.
  if (!input.invitationDeadline) return new Date(input.now.getTime() + input.defaultValidityHours * 3_600_000);
  // The last instant of the deadline day in the country the visit happens in, which is the day the brand was
  // shown. The lifespan does not cap it: a deadline the brand set is the answer to "how long", and capping it
  // here would expire the row before the date on the screen - the same defect, a different number.
  return endOfDayOn(input.countryCode, input.invitationDeadline);
}

/**
 * Whether an invitation can still be answered - the same rule the sweep applies, in TypeScript.
 *
 * The sweep expresses this in SQL over every pending row at once; this is the single-row form the accept path
 * reads. They are the same two clocks: the invitation's own expiry, and the campaign's deadline day. A test pins
 * that they agree, because a rule that exists twice is a rule that drifts.
 */
export function invitationIsClosed(input: {
  now: Date;
  /** The row's own expiry. Null is a row written before the column existed, so only the deadline can close it. */
  expiresAt: Date | null;
  invitationDeadline: string | null;
}): { closed: boolean; reason: 'expiry' | 'deadline' | null } {
  if (input.expiresAt && input.expiresAt.getTime() <= input.now.getTime()) return { closed: true, reason: 'expiry' };
  if (input.invitationDeadline && todayInOperatingZone(input.now) > input.invitationDeadline) {
    return { closed: true, reason: 'deadline' };
  }
  return { closed: false, reason: null };
}
