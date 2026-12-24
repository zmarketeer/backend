/**
 * Who WhatsApp may reach.
 *
 * Every message this platform sends over WhatsApp ends on a phone, and a phone belongs to a person who did
 * not ask to be part of a test. So the rule is not "the channel works" but "this number is on the list",
 * and the list starts empty: a deployment with no list sends nothing over WhatsApp and falls back to email.
 *
 * Comparison is on digits only, because the same number is written `+20 100 000 0001`, `00201000000001`
 * and `201000000001@s.whatsapp.net` in three different places, and a gate that matched the strings would
 * let two of the three through.
 */
export function digitsOnly(value: string): string {
  // A leading 00 is the international prefix, so `00201000000001` and `+201000000001` are one number and not
  // two. Stripped on both sides of the comparison, so an entry written either way matches either way.
  return value.replace(/[^0-9]/g, '').replace(/^00/, '');
}

export class WhatsAppAllowlist {
  private readonly numbers: ReadonlySet<string>;

  constructor(entries: readonly string[]) {
    this.numbers = new Set(entries.map(digitsOnly).filter((digits) => digits.length > 0));
  }

  /** Reads the comma-separated configuration value. Empty entries are ignored rather than read as "everyone". */
  static fromConfig(raw: string | null | undefined): WhatsAppAllowlist {
    return new WhatsAppAllowlist(
      (raw ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    );
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): WhatsAppAllowlist {
    return WhatsAppAllowlist.fromConfig(env.WHATSAPP_ALLOWLIST);
  }

  /** No entries at all: the channel reaches nobody, which is the state a fresh deployment is in. */
  get empty(): boolean {
    return this.numbers.size === 0;
  }

  /**
   * Whether this number may be reached. A number must match an entry exactly once the punctuation is gone:
   * a listed `201000000001` does not allow `2010000000012`, which is a different person's phone.
   */
  allows(number: string | null | undefined): boolean {
    const digits = digitsOnly(number ?? '');
    return digits.length > 0 && this.numbers.has(digits);
  }
}
