/**
 * The named things a person may do, and nothing about who they are.
 *
 * A role says which side of the platform someone is on. A permission says what they may reach inside it, and it
 * is granted per person because the thing it protects is other people's data rather than a screen. Every code
 * lives here so a grant, a guard and a screen all speak the same word: a string typed in two places is a typo
 * waiting to become a silent hole.
 */
export const PERMISSIONS = {
  /** Read the platform's WhatsApp conversations: every message that crossed the line, both directions. */
  CONVERSATIONS_READ: 'conversations.read',
  /**
   * Answer a conversation on the platform's WhatsApp line, as the platform.
   *
   * A separate permission from reading, and deliberately so: reading other people's messages is a reason
   * to be careful, and writing as the platform into someone's phone is a different act with a different
   * consequence. A person trusted with the first is not automatically trusted with the second, and the
   * permission is the only place that distinction can live.
   */
  CONVERSATIONS_WRITE: 'conversations.write',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

/** Every permission that exists, for a screen that lists them and a test that refuses an invented one. */
export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);
