import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { loadConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  JWT_SECRET: 'a-secret-long-enough',
};

function failure(env: NodeJS.ProcessEnv): Error {
  try {
    loadConfig(env);
  } catch (err) {
    return err as Error;
  }
  throw new Error('loadConfig was expected to throw');
}

describe('loadConfig', () => {
  it('returns the parsed config and applies defaults', () => {
    const cfg = loadConfig(valid);
    expect(cfg.DATABASE_URL).toBe(valid.DATABASE_URL);
    expect(cfg.PORT).toBe(3000);
    expect(cfg.DATABASE_POOL_MAX).toBe(10);
    expect(cfg.NODE_ENV).toBe('development');
  });

  it('defaults Centrifugo to the host-published port, not the in-compose one', () => {
    // compose publishes 8001 for a host-run API; 8000 only exists inside the compose network,
    // where every compose file sets the URL explicitly.
    expect(loadConfig(valid).CENTRIFUGO_API_URL).toBe('http://localhost:8001/api');
  });

  it('names every missing variable instead of dumping zod issues', () => {
    const err = failure({});
    expect(err.message).toContain('DATABASE_URL is missing');
    expect(err.message).toContain('JWT_SECRET is missing');
    expect(err.message).toContain('repo-root .env');
    expect(err.message).not.toContain('ZodError');
    expect(err.message).not.toContain('invalid_type');
    expect(err.message).not.toContain('"path"');
  });

  it('names only the variable that is actually missing', () => {
    const err = failure({ DATABASE_URL: valid.DATABASE_URL });
    expect(err.message).toContain('JWT_SECRET is missing');
    expect(err.message).not.toContain('DATABASE_URL');
  });

  it('says what is wrong with a value that is present but unusable', () => {
    const err = failure({ ...valid, JWT_SECRET: 'short' });
    expect(err.message).toContain('JWT_SECRET is invalid');
    expect(err.message).toContain('16');
    expect(err.message).not.toContain('ZodError');
  });

  it('throws a plain Error, not a ZodError', () => {
    const err = failure({});
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ZodError);
  });
});
