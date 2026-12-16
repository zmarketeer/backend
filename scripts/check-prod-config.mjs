#!/usr/bin/env node
/**
 * Refuse a merge whose required configuration is not in the production scope.
 *
 * On 14 December a required variable (WHATSAPP_CREDENTIAL_KEY) had been created in the preview scope
 * only. Every check was green, the deploy was green, and the api crash-looped for 28 minutes because
 * nothing asked the production environment what it actually held.
 *
 * This asks it, before the image is built. It reads the Coolify application's variables, keeps the
 * production ones, and fails naming every key from deploy/required-env.json that is not there. It never
 * prints a value - only key names and whether they are present.
 *
 * Env: the two the deploy job already uses - COOLIFY_TOKEN and COOLIFY_WEBHOOK_URL. The webhook URL
 * carries the application uuid and the host, so nothing new has to be configured for this: if the deploy
 * can authenticate and read its own deployment, this asks about the same application. Without them it
 * exits 2 and says it could not check, because an unverified gate that reports success is the outage
 * again.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const listPath = join(here, '..', 'deploy', 'required-env.json');

/**
 * What the production scope is missing, from the rows the API returned.
 *
 * Presence and emptiness are different findings, and a scoped token can only answer the first. Coolify
 * returns the variable rows to the CI token but blanks their values - the same token is refused outright
 * on other endpoints. So when every value in the production scope reads empty, the token cannot see
 * values and only absence is evidence. When at least one value is readable, an empty required key is a
 * real empty key. Reporting a masked value as an empty one failed every run on a token that was working
 * correctly, and a gate that cries wolf gets switched off.
 */
export function evaluate(envs, required) {
  const production = new Map(
    envs.filter((entry) => entry.is_preview === false).map((entry) => [entry.key, (entry.value ?? '').trim()]),
  );
  const valuesReadable = [...production.values()].some((value) => value !== '');
  const problems = [];
  for (const key of required) {
    if (!production.has(key)) {
      problems.push(`${key} is not in the production scope`);
      continue;
    }
    if (valuesReadable && production.get(key) === '') {
      problems.push(`${key} is in the production scope but empty`);
    }
  }
  return { problems, valuesReadable, present: required.filter((key) => production.has(key)) };
}

async function main() {
  const token = process.env.COOLIFY_TOKEN;
  const webhook = process.env.COOLIFY_WEBHOOK_URL;
  if (!token || !webhook) {
    console.error(
      'Cannot verify the production configuration: COOLIFY_TOKEN and COOLIFY_WEBHOOK_URL must be set for ' +
        'this repository. A gate that cannot run is not a passing gate.',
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

  const { problems, valuesReadable, present } = evaluate(envs, required);
  if (problems.length > 0) {
    console.error('The production environment is missing required configuration:');
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('Set these in Coolify for this application in the production scope, then merge.');
    process.exit(1);
  }
  const scope = valuesReadable
    ? 'carries all'
    : 'lists all (values are not readable with this token, so presence is what was checked):';
  console.log(`Production scope ${scope} ${required.length} required keys: ${present.join(', ')}`);
}

// Only when run as a program: the tests import `evaluate` and must not hit the network.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) await main();
