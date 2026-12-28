import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATION_LOCK_KEY } from '../src/db/migration-lock.js';

/**
 * The deploy used to stop the old api, run a separate one-shot `migrate` container to completion, and only then
 * start the replacement. On 2026-12-10 that ordering cost 2m28s of 503s on every backend deploy, and it did not
 * even buy the thing it looked like it bought: the old container was already gone, so a failed migration took
 * production down anyway. These hold the replacement in place - both containers migrate from their own image
 * before they serve, serialised by an advisory lock, with no ordering left to express in the compose file.
 */
const compose = readFileSync(join(process.cwd(), 'docker-compose.prod.yml'), 'utf8');

function service(name: string): string {
  const start = compose.indexOf(`\n  ${name}:`);
  expect(start, `service ${name} is missing from the compose file`).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n[ ]{2}[a-z][a-z0-9_-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('migrating before serving', () => {
  it('runs the migration from the api image before the api starts listening', () => {
    expect(service('api')).toContain('node dist/db/migrate.js && exec node dist/main.api.js');
  });

  it('runs the same migration from the worker image before the worker starts', () => {
    // The worker reads the schema too. Whichever container comes up first takes the lock and migrates.
    expect(service('worker')).toContain('node dist/db/migrate.js && exec node dist/main.worker.js');
  });

  it('keeps the social sweep off by default and passes provider keys only to the worker', () => {
    expect(service('worker')).toContain('SOCIAL_SWEEP_ENABLED: ${SOCIAL_SWEEP_ENABLED:-false}');
    expect(service('worker')).toContain('SOCIAL_SCRAPER_KEYS: ${SOCIAL_SCRAPER_KEYS:-}');
    expect(service('api')).not.toContain('SOCIAL_SWEEP_ENABLED');
    expect(service('api')).not.toContain('SOCIAL_SCRAPER_KEYS');
  });

  it('has no migrate service and no dependency on one', () => {
    expect(compose).not.toMatch(/\n {2}migrate:\n/);
    expect(service('api')).not.toContain('depends_on');
    expect(service('worker')).not.toContain('depends_on');
  });

  it('says where the migration actually runs on a deployment, which is not in this file', () => {
    // The command below is the backstop. What removes a migration from the deploy window is a setting that lives in
    // Coolify, outside this repository, so nothing here would notice if the doc and the setting drifted apart.
    const docs = readFileSync(join(process.cwd(), 'docs/deploy.md'), 'utf8');
    expect(docs).toContain('pre_deployment_command` is `node dist/db/migrate.js');
    expect(docs).toContain('`pre_deployment_command_container` is `api`');
    expect(compose).toContain('pre-deployment command');
    expect(compose).toContain('the backstop, not the mechanism');
  });

  it('keeps the lock key stable, because two images have to agree on it', () => {
    // A deploy replaces the containers one at a time. If a new image changed the key, its migration would take
    // a different lock from the container still running the previous image, and the two could migrate at once.
    expect(MIGRATION_LOCK_KEY).toBe(0x5a4d4d47);
  });
});
