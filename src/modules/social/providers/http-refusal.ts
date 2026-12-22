import type { ProviderRefusal } from './contract.js';
import { noteUnrecognisedStatus } from './unrecognised-status.js';

/**
 * Which refusal an HTTP answer is (WORK.md item 30).
 *
 * This is the boundary, and it is separate from `chain.ts` on purpose. The chain decides what to *do* with a
 * GONE: stop, because a second provider cannot resurrect what the platform removed. This decides which answers
 * *are* a GONE. Those are different jobs, and the second one is the one that gets written in a hurry the day a
 * provider lands - so it is written now, with its tests, and the adapter that arrives later calls it instead of
 * deciding for itself.
 *
 * The rules the specification sets: a confirmed 404 is GONE, 429 and 5xx stay TRANSIENT. Everything else is
 * named here rather than falling into a default that swallows it, because the failure mode of a default is a
 * 403 - a bad key, which someone must fix - being read as "this post is gone" and closing the record.
 *
 * Returns null for a status that is not a refusal at all: a success is the caller's to interpret, and turning a
 * 200 into a refusal would hide a provider that answered.
 */
export function refusalForStatus(
  status: number,
  detail?: string,
  source?: { platform?: string; provider?: string },
): ProviderRefusal | null {
  if (status >= 200 && status < 300) return null;
  const suffix = detail ? `: ${detail}` : '';

  // The post or the account does not exist. Nothing else will find it, so the chain stops.
  if (status === 404 || status === 410) {
    return { type: 'GONE', reason: `the platform answered ${status}${suffix}` };
  }

  // Rate limited: the provider could answer later, and says when. The chain moves on and the attempt records it.
  if (status === 429) {
    return { type: 'TRANSIENT', reason: `the platform rate-limited the read${suffix}` };
  }

  // The provider's own failure. Ours to retry, not ours to fix here.
  if (status >= 500 && status < 600) {
    return { type: 'TRANSIENT', reason: `the platform failed with ${status}${suffix}` };
  }

  // A key or a token that no longer works. TRANSIENT rather than UNSUPPORTED: the route can answer, this
  // credential cannot, and someone has to rotate it - which is a state a retry eventually clears.
  if (status === 401 || status === 403) {
    return { type: 'TRANSIENT', reason: `the platform refused the credential (${status})${suffix}` };
  }

  // A request this route does not accept: the wrong shape for this endpoint, or a post type it does not read.
  // Asking again changes nothing, so the chain moves on and the attempt says unsupported.
  if (status === 400 || status === 422) {
    return { type: 'UNSUPPORTED', reason: `the platform rejected the request as unreadable (${status})${suffix}` };
  }

  // Anything else, named rather than swallowed: we do not know what this answer means, so it must not stop the
  // chain (a GONE would) and it must not read as a fact about the post. The status travels in the reason so the
  // attempt log says exactly what arrived, and it is counted so a gap in our knowledge of a platform is visible
  // rather than behaving like a rate limit forever.
  noteUnrecognisedStatus({ status, platform: source?.platform, provider: source?.provider });
  return { type: 'TRANSIENT', reason: `unrecognised platform status ${status}${suffix}` };
}
