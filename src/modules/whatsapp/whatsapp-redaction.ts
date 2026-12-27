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

/**
 * The identifiers on a WhatsApp log line, reduced to what an operator actually needs.
 *
 * These lines are the platform's own record of a customer's line, and a log store keeps them far longer than the
 * session they came from. Two things on them are the person on the other end, not a credential and not test data:
 *
 * - a phone number, in `phoneNumber` (the paired line) or `lineNumber` (the line a message arrived on);
 * - a jid, which on WhatsApp is usually the number itself: `201000000000@s.whatsapp.net`, or the device form
 *   `201000000000:12@s.whatsapp.net`. Masking the phone field while leaving the jid beside it would be cosmetic.
 *
 * What stays is the part an operator needs: the last four digits, so two lines can be told apart and a
 * conversation matched to the complaint in front of them. A jid that is not phone-shaped - a group (`@g.us`) or a
 * LID - is left alone, because it is already not a number and masking it would destroy the identifier.
 */
const PHONE_JID = /^(\d+)(:\d+)?@(s\.whatsapp\.net|c\.us)$/;

const tail = (digits: string) => (digits.length > 4 ? `\u2022\u2022\u2022\u2022${digits.slice(-4)}` : '\u2022\u2022\u2022\u2022');

export function redactLogDetail(detail: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { ...detail };
  for (const key of ['phoneNumber', 'lineNumber'] as const) {
    const value = out[key];
    if (typeof value === 'string') out[key] = tail(value.replace(/[^0-9]/g, ''));
  }
  // The library also nests the account under `node`: { node: { username: '201000001234', ... } }. Reading the live
  // container output is what found it - the same number, in a different field, on a line written by code we do not
  // own. A reduction that only walks the top level would have missed it.
  const node = out.node;
  if (node && typeof node === 'object' && typeof (node as Record<string, unknown>).username === 'string') {
    const username = (node as Record<string, unknown>).username as string;
    if (/^\d{6,}$/.test(username)) out.node = { ...(node as Record<string, unknown>), username: tail(username) };
  }
  for (const key of ['conversationJid', 'senderJid', 'remoteJid', 'myPN'] as const) {
    const value = out[key];
    if (typeof value !== 'string') continue;
    const match = PHONE_JID.exec(value);
    if (match) out[key] = `${tail(match[1]!)}${match[2] ?? ''}@${match[3]!}`;
  }
  return out;
}
