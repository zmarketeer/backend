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
const startedAt = process.hrtime.bigint();

export function bootPhase(phase: string, detail: Record<string, unknown> = {}): void {
  const sinceStartMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  process.stdout.write(
    `${JSON.stringify({
      'service.name': 'zmarketeer-boot',
      'host.name': process.env.HOSTNAME ?? 'unknown',
      'log.level': 'INFO',
      timestamp: new Date().toISOString(),
      message: 'boot.phase',
      phase,
      sinceStartMs: Math.round(sinceStartMs * 10) / 10,
      ...detail,
    })}\n`,
  );
}

// This module is the entrypoint's first import, so this line is as close to the process start as the code can get.
// The next phase, `main-entry`, fires after every other import has been loaded, so the gap between the two is the
// module loading itself.
bootPhase('boot-trace-loaded');
