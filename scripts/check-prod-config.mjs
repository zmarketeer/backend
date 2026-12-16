#!/usr/bin/env node
/**
 * Refuse a merge whose required configuration is not in the production scope.
 *
 * On 14 December a required variable (WHATSAPP_CREDENTIAL_KEY) had been created in the preview scope
 * only. Every check was green, the deploy was green, and the api crash-looped for 28 minutes because
 * nothing asked the production environment what it actually held.
 *
 * This asks it, before the image is built. It reads the Coolify application's variables, keeps the
 * production ones, and fails naming every key from deploy/required-env.json that is absent or empty
 * there. It never prints a value - only key names and whether they are present.
 *
 * Env: the two the deploy job already uses - COOLIFY_TOKEN and COOLIFY_WEBHOOK_URL. The webhook URL
 * carries the application uuid and the host, so nothing new has to be configured for this: if the
 * deploy can authenticate and read its own deployment, this can read the variables too. Without them it
 * exits 2 and says it could not check, because an unverified gate that reports success is the outage
 * again.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const listPath = join(here, '..', 'deploy', 'required-env.json');

const token = process.env.COOLIFY_TOKEN;
const webhook = process.env.COOLIFY_WEBHOOK_URL;

if (!token || !webhook) {
  console.error(
    'Cannot verify the production configuration: COOLIFY_TOKEN and COOLIFY_WEBHOOK_URL must be set for this ' +
      'repository. A gate that cannot run is not a passing gate.',
  );
  process.exit(2);
}

// The deploy webhook is https://<host>/api/v1/deploy?uuid=<application uuid>: the same host and the same
// application the deploy job uses, so the gate cannot check a different environment than the one deployed.
let url;
try {
  url = new URL(webhook);
} catch {
  console.error('COOLIFY_WEBHOOK_URL is not a URL, so the application cannot be identified.');
  process.exit(2);
}
const appUuid = url.searchParams.get('uuid');
if (!appUuid) {
  console.error('COOLIFY_WEBHOOK_URL carries no uuid, so the application cannot be identified.');
  process.exit(2);
}
const base = `${url.origin}/api/v1`;

const required = JSON.parse(readFileSync(listPath, 'utf8')).keys;

const response = await fetch(`${base}/applications/${appUuid}/envs`, {
  headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
});
if (!response.ok) {
  console.error(`Cannot read the application's variables: ${response.status} ${response.statusText}`);
  process.exit(2);
}

const envs = await response.json();
if (!Array.isArray(envs)) {
  console.error('The variables endpoint did not return a list.');
  process.exit(2);
}

// is_preview false is the production scope. A key that exists only in the preview scope is exactly the
// 14 December failure: present, green, and absent where the deploy actually runs.
const production = new Map(
  envs.filter((entry) => entry.is_preview === false).map((entry) => [entry.key, (entry.value ?? '').trim()]),
);

const problems = [];
for (const key of required) {
  if (!production.has(key)) problems.push(`${key} is not in the production scope`);
  else if (production.get(key) === '') problems.push(`${key} is in the production scope but empty`);
}

if (problems.length > 0) {
  console.error('The production environment is missing required configuration:');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error('Set these in Coolify for this application in the production scope, then merge.');
  process.exit(1);
}

console.log(`Production scope carries all ${required.length} required keys: ${required.join(', ')}`);
