/**
 * What a provider says about its own meter, read off the response it just sent.
 *
 * The pool keeps its own count, and a count is a guess until the provider confirms it: a plan tier
 * changes, a request is counted twice, an operator types 20 where the page said 200. The provider puts
 * the true numbers on every answer, so the pool takes them rather than trusting its arithmetic - and
 * when the two disagree, the answer that came with the response wins.
 *
 * The reset is the part that has to be read carefully. This provider sends it as a relative duration in
 * seconds (`2676772` means "about 31 days from now"), not as an instant and not as a calendar date, so
 * it is converted here, at the moment the response arrived. Storing the number itself would mean a row
 * whose meaning drifts every second it sits in the database.
 */

/** The numbers a provider reported, in the pool's own vocabulary. Null means the provider did not say. */
export type ProviderLimits = {
  /** How many requests the plan allows in its period, as the provider states it now. */
  limit: number | null;
  /** How many are left, as the provider states it now. */
  remaining: number | null;
  /** When the period rolls over, converted from a relative duration to an instant. */
  resetAt: Date | null;
  /** Seconds the provider asked us to wait, when it refused with a 429. */
  retryAfterSeconds: number | null;
};

const LIMIT_HEADERS = ['x-ratelimit-requests-limit', 'x-ratelimit-limit'] as const;
const REMAINING_HEADERS = ['x-ratelimit-requests-remaining', 'x-ratelimit-remaining'] as const;
const RESET_HEADERS = ['x-ratelimit-requests-reset', 'x-ratelimit-reset'] as const;

type HeaderSource = Headers | Record<string, string | string[] | null | undefined> | null | undefined;

function read(source: HeaderSource, names: readonly string[]): string | null {
  if (!source) return null;
  for (const name of names) {
    let value: string | string[] | null | undefined = null;
    if (typeof (source as Headers).get === 'function') {
      value = (source as Headers).get(name);
    } else {
      const bag = source as Record<string, string | string[] | null | undefined>;
      value = bag[name] ?? bag[name.toUpperCase()] ?? null;
    }
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === 'string' && first.trim().length > 0) return first.trim();
  }
  return null;
}

function count(raw: string | null): number | null {
  if (raw === null) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/**
 * Reads the rate-limit headers off one response.
 *
 * Returns null when the provider said nothing about its meter, which is not a failure: a provider that
 * reports nothing leaves the pool on its own count, and the caller must be able to tell that apart from
 * a provider that reported zero left.
 */
export function parseProviderLimits(headers: HeaderSource, now: Date): ProviderLimits | null {
  const limit = count(read(headers, LIMIT_HEADERS));
  const remaining = count(read(headers, REMAINING_HEADERS));
  const resetRaw = read(headers, RESET_HEADERS);
  const retryAfterRaw = read(headers, ['retry-after']);
  if (limit === null && remaining === null && resetRaw === null && retryAfterRaw === null) return null;

  let resetAt: Date | null = null;
  if (resetRaw !== null) {
    const seconds = Number(resetRaw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      // A relative duration. The provider's own convention is seconds; anything large enough to be an
      // absolute epoch is treated as one, because a value that big cannot be a duration this pool will
      // ever wait out.
      resetAt = seconds > 1_000_000_000 ? new Date(seconds * 1000) : new Date(now.getTime() + seconds * 1000);
    } else {
      const parsed = new Date(resetRaw);
      if (!Number.isNaN(parsed.getTime())) resetAt = parsed;
    }
  }

  let retryAfterSeconds: number | null = null;
  if (retryAfterRaw !== null) {
    const seconds = Number(retryAfterRaw);
    if (Number.isFinite(seconds) && seconds > 0) {
      retryAfterSeconds = Math.ceil(seconds);
    } else {
      const parsed = new Date(retryAfterRaw);
      if (!Number.isNaN(parsed.getTime())) {
        retryAfterSeconds = Math.max(1, Math.ceil((parsed.getTime() - now.getTime()) / 1000));
      }
    }
  }

  return { limit, remaining, resetAt, retryAfterSeconds };
}

/**
 * What the provider's numbers imply for the pool's counter: how many of the period are spent.
 *
 * Null when the provider stated only one of the two numbers, because half a subtraction is not a
 * correction - it is a guess wearing the provider's authority.
 */
export function spentFromLimits(limits: ProviderLimits | null): number | null {
  if (!limits || limits.limit === null || limits.remaining === null) return null;
  return Math.max(0, limits.limit - limits.remaining);
}
