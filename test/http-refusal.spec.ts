import { describe, expect, it } from 'vitest';
import { classifyNetworkFailure } from '../src/modules/social/adapters/rapidapi.provider.js';
import { refusalForStatus } from '../src/modules/social/providers/http-refusal.js';
import { resetUnrecognisedStatuses, unrecognisedStatuses } from '../src/modules/social/providers/unrecognised-status.js';

/**
 * WORK.md item 30: which HTTP answer is which refusal.
 *
 * One case per rule the specification names, plus the answers it does not name - because the failure mode of a
 * default is a 403, a bad key somebody has to rotate, being read as "this post is gone" and closing the record.
 */
describe('an HTTP answer as a refusal', () => {
  it('treats a confirmed 404 as GONE, which ends the chain', () => {
    expect(refusalForStatus(404)).toMatchObject({ type: 'GONE' });
    expect(refusalForStatus(410)).toMatchObject({ type: 'GONE' });
    expect(refusalForStatus(404)?.reason).toContain('404');
  });

  it('keeps 429 transient and carries what the platform suggested', () => {
    const refused = refusalForStatus(429, 'slow down');
    expect(refused?.type).toBe('TRANSIENT');
    expect(refused?.reason).toContain('slow down');
  });

  it('keeps every 5xx transient', () => {
    for (const status of [500, 502, 503, 504, 599]) {
      expect(refusalForStatus(status)?.type, `status ${status}`).toBe('TRANSIENT');
    }
  });

  it('reads a dead credential as transient, because the route can answer and the key cannot', () => {
    // Not GONE: the post is not gone, and not UNSUPPORTED: this provider can serve it with a working key.
    expect(refusalForStatus(401)?.type).toBe('TRANSIENT');
    expect(refusalForStatus(403)?.type).toBe('TRANSIENT');
  });

  it('reads a request the route does not accept as unsupported, so the chain moves on without stopping', () => {
    expect(refusalForStatus(400)?.type).toBe('UNSUPPORTED');
    expect(refusalForStatus(422)?.type).toBe('UNSUPPORTED');
  });

  it('names an unrecognised status instead of swallowing it, and never as GONE', () => {
    const refused = refusalForStatus(418);
    expect(refused?.type).toBe('TRANSIENT');
    expect(refused?.reason).toContain('418');
    expect(refused?.reason).toContain('unrecognised');
  });

  it('answers null for a success, because a 200 is the caller\'s to interpret', () => {
    expect(refusalForStatus(200)).toBeNull();
    expect(refusalForStatus(204)).toBeNull();
  });
});

describe('a status nobody has a rule for', () => {
  it('travels as TRANSIENT, says which status, and is counted against the provider that sent it', () => {
    resetUnrecognisedStatuses();
    // 418 is not a rate limit, not a 5xx, not a credential problem and not a malformed request: it is a gap in our
    // knowledge of a platform, and it must not stop the chain while behaving like a 429 in silence.
    const refused = refusalForStatus(418, 'teapot', { platform: 'INSTAGRAM', provider: 'rapidapi' });
    expect(refused?.type).toBe('TRANSIENT');
    expect(refused?.reason).toContain('418');
    expect(refused?.reason).toContain('unrecognised');

    const counted = unrecognisedStatuses();
    expect(counted).toHaveLength(1);
    expect(counted[0]).toMatchObject({ platform: 'INSTAGRAM', provider: 'rapidapi', status: 418, count: 1 });

    refusalForStatus(418, undefined, { platform: 'INSTAGRAM', provider: 'rapidapi' });
    expect(unrecognisedStatuses()[0].count).toBe(2);
    // A known status is never counted: only the ones we have no rule for are the gap.
    refusalForStatus(429, undefined, { platform: 'INSTAGRAM', provider: 'rapidapi' });
    expect(unrecognisedStatuses()[0].count).toBe(2);
  });

  it('counts even when the caller did not say who answered', () => {
    resetUnrecognisedStatuses();
    refusalForStatus(451);
    expect(unrecognisedStatuses()[0]).toMatchObject({ platform: 'unrecorded', provider: 'unrecorded', status: 451 });
  });
});

describe('classifying a failure nobody answered', () => {
  it('separates never sent from may have been sent', () => {
    expect(classifyNetworkFailure({ cause: { code: 'ECONNREFUSED' } })).toEqual({ kind: 'unspent', code: 'ECONNREFUSED' });
    expect(classifyNetworkFailure({ cause: { code: 'ENOTFOUND' } })).toEqual({ kind: 'unspent', code: 'ENOTFOUND' });
    expect(classifyNetworkFailure({ cause: { code: 'ECONNRESET' } })).toEqual({ kind: 'unknown', code: 'ECONNRESET' });
    expect(classifyNetworkFailure({ name: 'AbortError' })).toEqual({ kind: 'unknown', code: 'AbortError' });
  });
});
