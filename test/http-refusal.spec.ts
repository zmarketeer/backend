import { describe, expect, it } from 'vitest';
import { refusalForStatus } from '../src/modules/social/providers/http-refusal.js';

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
