/**
 * What a login code looks like once it is written down.
 *
 * A code is a one-time credential, and both tables that touch it keep their rows: `whatsapp_messages` is the
 * conversation and nothing ever deletes it, and the outbox keeps a delivered row for thirty days. The fact is
 * worth keeping - a code went to this number at this time and WhatsApp gave it this id - and the code itself is
 * not, because a permanent copy of a working code is a liability rather than a record.
 *
 * The marker is the outbox key: the OTP transport is the only writer that prefixes a key with `otp:`, so the
 * transport's own key is what says "this row carries a credential". Nothing else has to be trusted to say so.
 */
export const REDACTED_OTP_BODY = '[كود الدخول - محجوب]';

/** The outbox key prefix the OTP transport writes. */
export const OTP_KEY_PREFIX = 'otp:';
