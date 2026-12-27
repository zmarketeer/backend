#!/usr/bin/env node
/**
 * Measure a deploy's 503 window from outside, instead of bounding it with two probes.
 *
 * `docs/deploy.md` section 7.2 records what is known: Coolify cannot roll a Docker Compose resource, so the api
 * container is replaced and the proxy has no backend for a stretch. The length of that stretch has been measured
 * once, and every other number in that file is either an upper bound or a container-local reading that never saw
 * the edge at all.
 *
 * Run this before a merge and leave it running across the deploy:
 *
 *   node scripts/deploy-window-probe.mjs --expect <full-40-char-merge-sha>
 *
 * It polls `/health` every two seconds, keeps every sample, and stops when the commit changes - printing the last
 * moment the old commit answered, the first moment the new one did, and everything in between with its status.
 * That stretch is the window a brand cannot load a screen.
 *
 * No dependencies and no writes: it only reads a public endpoint.
 */

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const url = option('url', 'https://api.oktomart.com/health');
const intervalMs = Number(option('interval', '2000'));
const timeoutSeconds = Number(option('timeout', '900'));
const expect = (option('expect', '') || '').trim();
// A deploy outlives one shell call, so the samples can be appended across several runs and reported at the end.
const logPath = option('log', '');
const fromLog = option('from-log', '');

if (!Number.isFinite(intervalMs) || intervalMs < 250) {
  console.error('interval must be at least 250ms');
  process.exit(64);
}

import { appendFileSync, readFileSync } from 'node:fs';

const started = Date.now();
const deadline = started + timeoutSeconds * 1000;
const samples = [];
let firstCommit = null;
let transition = null;

const stamp = (ms) => new Date(ms).toISOString();

async function once() {
  const at = Date.now();
  let status = 0;
  let commit = null;
  try {
    const response = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
    status = response.status;
    if (status === 200) {
      const body = await response.json().catch(() => null);
      commit = typeof body?.commit === 'string' ? body.commit : null;
    }
  } catch (error) {
    // A refused connection is part of the window, not a reason to stop: the proxy has no backend.
    status = -1;
    commit = null;
  }
  samples.push({ at, status, commit });
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ at, status, commit })}\n`);
  return { at, status, commit };
}

function report() {
  const ok = samples.filter((sample) => sample.status === 200);
  const old = ok.filter((sample) => sample.commit === firstCommit);
  const next = ok.filter((sample) => sample.commit && sample.commit !== firstCommit);
  const lastOld = old.length ? old[old.length - 1].at : null;
  const firstNew = next.length ? next[0].at : null;

  console.log(`\nsamples: ${samples.length} over ${Math.round((Date.now() - started) / 1000)}s`);
  console.log(`200: ${ok.length}   503: ${samples.filter((s) => s.status === 503).length}   ` +
    `other: ${samples.filter((s) => s.status !== 200 && s.status !== 503).length}`);
  console.log(`first commit seen: ${firstCommit ?? '(none)'}`);
  console.log(`last 200 on the old commit: ${lastOld ? stamp(lastOld) : '(never)'}`);
  console.log(`first 200 on the new commit: ${firstNew ? stamp(firstNew) : '(never)'}`);
  if (lastOld && firstNew) {
    console.log(`WINDOW: ${((firstNew - lastOld) / 1000).toFixed(1)}s with no answer from the new commit`);
  }
  const bad = samples.filter((sample) => sample.status !== 200);
  if (bad.length) {
    console.log('non-200 samples:');
    for (const sample of bad) console.log(`  ${stamp(sample.at)}  ${sample.status}`);
  }
  if (expect) console.log(`expected commit: ${expect}  ${next.some((s) => s.commit === expect) ? 'SEEN' : 'NOT SEEN'}`);
}

function loadLog() {
  const rows = readFileSync(fromLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  samples.push(...rows);
}

async function loop() {
  while (Date.now() < deadline) {
    const sample = await once();
    if (firstCommit === null && sample.status === 200 && sample.commit) {
      firstCommit = sample.commit;
      console.log(`watching ${url} every ${intervalMs}ms; baseline commit ${firstCommit}`);
    }
    if (firstCommit && sample.status === 200 && sample.commit && sample.commit !== firstCommit) {
      transition = sample.commit;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  report();
  process.exit(transition ? 0 : 2);
}

if (fromLog) {
  loadLog();
  firstCommit = samples.find((sample) => sample.status === 200 && sample.commit)?.commit ?? null;
  report();
  process.exit(0);
}

process.on('SIGINT', () => {
  report();
  process.exit(0);
});

loop();
