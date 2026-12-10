import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The image's Docker HEALTHCHECK fetches http://127.0.0.1:3000/health, so it runs in every container
 * built from that image. The worker serves no HTTP, so that check can never pass there, and the whole
 * stack reports unhealthy while the API answers fine. This holds the split in place: the API keeps the
 * HTTP check, the worker opts out of it.
 */
const compose = readFileSync(join(process.cwd(), 'docker-compose.prod.yml'), 'utf8');

/** One top-level service block, from its `  name:` line to the next one. */
function service(name: string): string {
  const start = compose.indexOf(`\n  ${name}:`);
  expect(start, `service ${name} is missing from the compose file`).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9_-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('the healthcheck the image ships', () => {
  it('is switched off for the worker, which serves no HTTP to check', () => {
    const worker = service('worker');
    expect(worker).toContain('healthcheck:');
    expect(worker).toMatch(/healthcheck:\s*\n\s*disable:\s*true/);
  });

  it('still runs for the api, which is the container it was written for', () => {
    const api = service('api');
    expect(api).not.toMatch(/disable:\s*true/);
    // The api command now migrates first and then execs the server, so the assertion is on the exec half:
    // the container that keeps the HTTP healthcheck is still the one that serves HTTP.
    expect(api).toContain('exec node dist/main.api.js');
  });
});
