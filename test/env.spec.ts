import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRepoRoot, loadDotenv } from '../src/env.js';

function tempRepo(envBody: string | null): string {
  const root = mkdtempSync(join(tmpdir(), 'zmarketeer-env-'));
  writeFileSync(join(root, 'package.json'), '{"name":"fixture"}');
  if (envBody !== null) writeFileSync(join(root, '.env'), envBody);
  mkdirSync(join(root, 'src', 'db'), { recursive: true });
  return root;
}

describe('findRepoRoot', () => {
  it('finds the root from a nested directory, not from the working directory', () => {
    const root = tempRepo(null);
    expect(findRepoRoot(join(root, 'src', 'db'))).toBe(root);
  });

  it('returns null when no package.json exists above the start', () => {
    expect(findRepoRoot('/proc')).toBeNull();
  });
});

describe('loadDotenv', () => {
  it('reads the file into the given environment and reports the path', () => {
    const root = tempRepo('DATABASE_URL=postgres://from-file\n# a comment\nJWT_SECRET="quoted secret value"\n');
    const env: NodeJS.ProcessEnv = {};
    expect(loadDotenv(root, env)).toBe(join(root, '.env'));
    expect(env.DATABASE_URL).toBe('postgres://from-file');
    expect(env.JWT_SECRET).toBe('quoted secret value');
  });

  it('never overrides a variable that is already set', () => {
    const root = tempRepo('DATABASE_URL=postgres://from-file\nJWT_SECRET=from-file-secret\n');
    const env: NodeJS.ProcessEnv = { DATABASE_URL: 'postgres://exported' };
    loadDotenv(root, env);
    expect(env.DATABASE_URL).toBe('postgres://exported');
    expect(env.JWT_SECRET).toBe('from-file-secret');
  });

  it('is a no-op when the file is absent', () => {
    const root = tempRepo(null);
    const env: NodeJS.ProcessEnv = {};
    expect(loadDotenv(root, env)).toBeNull();
    expect(env).toEqual({});
  });

  it('reports null instead of throwing when there is no repo root', () => {
    expect(loadDotenv('/proc', {})).toBeNull();
  });
});
