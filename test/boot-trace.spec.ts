import { describe, expect, it, vi } from 'vitest';
import { bootPhase } from '../src/boot-trace.js';
import { serviceName } from '../src/common/json-logger.js';

/**
 * The boot trace exists to place a hundred unexplained seconds, and it can only do that if a line is cheap,
 * machine-readable, and says nothing it should not. The last one is the assertion that matters: a trace that
 * quietly starts carrying the environment or a path turns a diagnostic into a disclosure, and it would do it
 * on every boot rather than once.
 */
describe('the boot trace', () => {
  it('writes one line per phase, with a duration and no environment', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      bootPhase('probe');
      const line = String(write.mock.calls.at(-1)?.[0] ?? '');
      expect(line.endsWith('\n')).toBe(true);
      const parsed = JSON.parse(line);
      expect(parsed.phase).toBe('probe');
      expect(typeof parsed.sinceStartMs).toBe('number');
      expect(parsed.message).toBe('boot.phase');
      // The process's own name, not a third one. This is the assertion that would have caught the first version: it
      // named itself `zmarketeer-boot`, and the log surface that the deploy is read from returns only lines carrying
      // the app's service name, so every phase line was written and none was ever visible.
      expect(parsed['service.name']).toBe(serviceName('zmarketeer-api'));
      // The whole shape, named: a field added here is a field that boots on every container, so it is a decision
      // and not an accident.
      expect(Object.keys(parsed).sort()).toEqual(
        ['host.name', 'log.level', 'message', 'phase', 'service.name', 'sinceStartMs', 'timestamp'].sort(),
      );
    } finally {
      write.mockRestore();
    }
  });
});
