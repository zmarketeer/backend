import { describe, expect, it } from 'vitest';
import { JsonLogger, serviceName } from '../src/common/json-logger.js';

/**
 * The log line the drain forwards.
 *
 * The service name is the whole point: Coolify's drain sets `coolify.server_name` and renames a
 * `COOLIFY_APP_NAME` field that no log record carries, so without a name on the line itself every row in the
 * log store arrives with an empty Service Name and an error cannot be traced to the api or the worker.
 */
describe('a log line carries its service', () => {
  it('names the service, the host, the level and the time on every line', () => {
    const line = new JsonLogger('zmarketeer-api').line('INFO', 'listening on 3000', 'Bootstrap');
    expect(line).toMatchObject({
      'service.name': 'zmarketeer-api',
      'log.level': 'INFO',
      'log.logger': 'Bootstrap',
      message: 'listening on 3000',
    });
    expect(line['host.name']).toBeTruthy();
    expect(typeof line.timestamp).toBe('string');
  });

  it('keeps one record on one line, whatever the message holds', () => {
    const line = new JsonLogger('zmarketeer-worker').line('ERROR', 'two\nlines', 'Worker', 'Error: boom\n  at x');
    // Serialised by the caller; a newline left raw would split one event into two rows in the log store.
    expect(JSON.stringify(line)).not.toContain('\n');
    expect(line['error.stack']).toContain('at x');
  });

  it('takes the name from the environment when the deployment sets one, and says which binary otherwise', () => {
    const before = process.env.LOG_SERVICE_NAME;
    delete process.env.LOG_SERVICE_NAME;
    expect(serviceName('zmarketeer-api')).toBe('zmarketeer-api');
    process.env.LOG_SERVICE_NAME = 'oktomart-api';
    expect(serviceName('zmarketeer-api')).toBe('oktomart-api');
    if (before === undefined) delete process.env.LOG_SERVICE_NAME;
    else process.env.LOG_SERVICE_NAME = before;
  });
});
