import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

/**
 * The repo root is the nearest directory above this module that holds a package.json.
 * Resolving it from the module's own location, never from the working directory, is what
 * makes `pnpm start:api`, `nest start --watch` and the db scripts read the same .env
 * whether they are launched from the repo root or from a subdirectory.
 */
export function findRepoRoot(start: string): string | null {
  const { root } = parse(start);
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dir === root) return null;
    dir = dirname(dir);
  }
}

/**
 * Reads <root>/.env into `env` and returns the file it read, or null when there is none.
 * A variable already present in the process environment wins: an exported value or a
 * container's environment is never overridden by a developer's local file.
 */
export function loadDotenv(root: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const file = join(root, '.env');
  if (!existsSync(file)) return null;
  const parsed = parseEnv(readFileSync(file, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined) env[key] = value;
  }
  return file;
}

function bootEnv(): string | null {
  // Tests set their own environment; a developer's .env must not leak into a run.
  if (process.env.VITEST) return null;
  const here = dirname(fileURLToPath(import.meta.url));
  const root = findRepoRoot(here);
  return root ? loadDotenv(root) : null;
}

/** The .env file this process loaded, or null when it runs on the ambient environment. */
export const envFileLoaded: string | null = bootEnv();
