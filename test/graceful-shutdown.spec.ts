import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';

/**
 * Docker stops a container with SIGTERM and only kills it when the stop timeout runs out. What matters
 * to a person is whether the request they were making when the deploy started gets an answer or a
 * dropped connection, so this test holds a request open, sends the signal the container receives, and
 * asks for the answer.
 */
/**
 * A build produced for this tree, when one was handed over.
 *
 * The fixture runs from `dist`, and compiling the whole application is the most expensive thing in this
 * suite: 165 seconds on a runner for a single case. CI builds it once and points every shard at the same
 * output, so this spec spends its time on shutdown rather than on tsc. With nothing handed over - a
 * developer running this file alone, or a cache miss - it builds its own, which is why the fallback is
 * exercised every day rather than only on the day the cache is cold.
 */
const prebuiltDist = process.env.ZMARKETEER_PREBUILT_DIST;
const hasPrebuiltDist = () => Boolean(prebuiltDist) && existsSync(`${prebuiltDist}/bootstrap.js`) && existsSync(`${prebuiltDist}/shutdown.js`);

beforeAll(async () => {
  if (hasPrebuiltDist()) return;
  // The fixture runs from dist: Nest's injection needs the decorator metadata tsc emits. It does not need
  // the tree typechecked: the quality job does that on the same tree on every push, and `--noCheck` emits
  // byte-identical output (233 files, diff -r clean) in 14s instead of 25s on a developer box.
  await new Promise<void>((resolve, reject) => {
    const build = spawn('pnpm', ['exec', 'tsc', '-p', 'tsconfig.build.json', '--noCheck'], { cwd: process.cwd(), env: process.env });
    let out = '';
    build.stdout.on('data', (c: Buffer) => (out += c.toString()));
    build.stderr.on('data', (c: Buffer) => (out += c.toString()));
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('build failed: ' + out))));
  });
}, 300000);

/**
 * How long the fixture gets to print its port.
 *
 * Sixty seconds was enough on an idle machine and not on a shared runner: on 2026-12-19 the shard-3 job
 * timed this out at 60.7s with the child still booting, while the same spec passed in another shard's run
 * minutes later. The assertion is unchanged - a request in hand at SIGTERM must be answered - and this only
 * gives a loaded runner room to reach the point where it can be made. The message names what the child was
 * doing, so the next failure says whether it died or was still starting.
 */
const START_TIMEOUT_MS = 180_000;

const startApi = () =>
  new Promise<{ child: ChildProcessWithoutNullStreams; port: number }>((resolve, reject) => {
    const child = spawn('node', ['test/fixtures/api-child.mjs'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://unused@127.0.0.1:1/unused',
        JWT_SECRET: process.env.JWT_SECRET ?? 'graceful-shutdown-test-secret-0123456789',
        WHATSAPP_CREDENTIAL_KEY: process.env.WHATSAPP_CREDENTIAL_KEY ?? 'graceful-shutdown-whatsapp-key-0123456789',
      },
    });
    let out = '';
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `api did not start in ${START_TIMEOUT_MS / 1000}s (child ${child.exitCode === null ? 'still running' : `exited with ${child.exitCode}`}): ${out}`,
          ),
        ),
      START_TIMEOUT_MS,
    );
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const match = out.match(/LISTENING (\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]) });
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('api exited before it listened, code ' + code + ': ' + out));
    });
  });

describe('graceful shutdown', () => {
  it('finishes the request in hand after SIGTERM instead of dropping it', async () => {
    const { child, port } = await startApi();
    const socket = net.connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));

    // A request that has arrived but is not complete: the server is holding it.
    socket.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    await new Promise((resolve) => setTimeout(resolve, 250));

    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 400));
    // A process killed by a signal reports exitCode null and signalCode set, so both have to be clear
    // for the api to still be alive here.
    expect({ exitCode: child.exitCode, signalCode: child.signalCode }).toEqual({ exitCode: null, signalCode: null });

    const response = new Promise<string>((resolve, reject) => {
      let body = '';
      socket.on('data', (chunk: Buffer) => (body += chunk.toString()));
      socket.on('close', () => resolve(body));
      socket.on('error', reject);
    });
    socket.write('\r\n');
    const text = await response;
    socket.destroy();

    expect(text.startsWith('HTTP/1.1 200')).toBe(true);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('api did not exit after the request finished')), 10000);
      child.on('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    // Must stay above START_TIMEOUT_MS: with the test capped below the start guard, a loaded runner
    // reports a bare "Test timed out" and the guard's message - what the child was doing when it never
    // listened - is unreachable. On 27 December this shard spent 197s on the file and died at exactly
    // 90000ms inside startApi(), which reads as a broken shutdown and was a slow boot.
  }, 240_000);
});
