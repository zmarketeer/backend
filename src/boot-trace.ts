/**
 * Where a container's boot time went, one line per phase.
 *
 * On 2026-12-28 the api container that deployed `5b98140c` spent 99.9s between its migrate finishing and Nest
 * logging "Starting Nest application...", where the container before it spent 3.6s on the same stretch and the
 * worker on the same host spent 11.1s. Nothing is logged in that stretch, so there was no way to say whether the
 * time went to module loading, to reading the environment, or to building the app - and a production window of
 * 302.6s is not a thing to explain by guessing.
 *
 * Three lines, written as early as this process can write them, with the milliseconds since the process started.
 * They carry a phase name and a duration and nothing else: no environment, no paths, no configuration.
 */
import { serviceName, writeLine } from './common/json-logger.js';

const startedAt = process.hrtime.bigint();

/**
 * A phase line, written as the api writes every other line it emits.
 *
 * It names the process it belongs to rather than itself. The first version of this file called the writer
 * `zmarketeer-boot`, and not one of its lines reached the log surface the deploy is read from: every line that
 * surface returns carries the app's own service name, and a line claiming a third one is not the api's to show. A
 * diagnostic nobody can read is not a diagnostic, so this is the same writer the shutdown hook and the socket use.
 */
export function bootPhase(phase: string, detail: Record<string, unknown> = {}): void {
  const sinceStartMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  writeLine(serviceName('zmarketeer-api'), 'INFO', 'boot.phase', {
    phase,
    sinceStartMs: Math.round(sinceStartMs * 10) / 10,
    ...detail,
  });
}

// This module is the entrypoint's first import, so this line is as close to the process start as the code can get.
// The next phase, `main-entry`, fires after every other import has been loaded, so the gap between the two is the
// module loading itself.
bootPhase('boot-trace-loaded');
