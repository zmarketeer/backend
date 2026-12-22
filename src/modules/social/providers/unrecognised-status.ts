import { Logger } from '@nestjs/common';

/**
 * The platform answers we have no rule for, counted (WORK.md item 30).
 *
 * `refusalForStatus` names an unrecognised status rather than swallowing it, and sends it down the chain as
 * TRANSIENT. That is the safe direction, and it is also the one that can hide a gap forever: a status nobody has
 * taught the mapper about behaves exactly like a rate limit, the chain moves on, the caller retries, and nothing
 * ever asks anyone to go and add the rule. So every unrecognised answer is counted here, keyed by the platform,
 * the provider and the status, and logged the first time it is seen.
 *
 * This is deliberately a counter and a log line rather than a table: it is a note to whoever is reading the
 * worker's output, not a fact about a campaign, and a table would need a migration and a screen for something
 * that should be fixed by editing one function.
 *
 * The count lives in the process, so it resets on a deploy. The log line does not, which is why both exist.
 */
export type UnrecognisedStatusNote = {
  platform: string;
  provider: string;
  status: number;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
};

const seen = new Map<string, UnrecognisedStatusNote>();
const logger = new Logger('scraper-unrecognised-status');

/**
 * Record one unrecognised answer.
 *
 * The log line fires on the first sighting and then on each doubling of the count, so a status that keeps
 * arriving is news once and a total afterwards instead of a line per call burying the news in its own repetition.
 */
export function noteUnrecognisedStatus(input: {
  status: number;
  platform?: string;
  provider?: string;
}): UnrecognisedStatusNote {
  const platform = input.platform ?? 'unrecorded';
  const provider = input.provider ?? 'unrecorded';
  const key = `${platform}/${provider}/${input.status}`;
  const now = new Date().toISOString();
  const note = seen.get(key) ?? {
    platform,
    provider,
    status: input.status,
    count: 0,
    firstSeenAt: now,
    lastSeenAt: now,
  };
  note.count += 1;
  note.lastSeenAt = now;
  seen.set(key, note);
  if (note.count === 1 || (note.count & (note.count - 1)) === 0) {
    logger.warn(
      `unrecognised platform status ${note.status} from ${note.provider} on ${note.platform} ` +
        `(seen ${note.count}x since boot) - no rule maps it, so it travelled as TRANSIENT`,
    );
  }
  return note;
}

/** Every unrecognised answer seen since boot, most frequent first. */
export function unrecognisedStatuses(): UnrecognisedStatusNote[] {
  return [...seen.values()].sort((a, b) => b.count - a.count || a.platform.localeCompare(b.platform));
}

/** For tests, and for anything that wants a fresh window. Never called by the job itself. */
export function resetUnrecognisedStatuses(): void {
  seen.clear();
}
