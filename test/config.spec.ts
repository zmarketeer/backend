import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { loadConfig, loadDatabaseConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  JWT_SECRET: 'a-secret-long-enough',
  // Required with no fallback, so every environment that builds a config has to name one.
  WHATSAPP_CREDENTIAL_KEY: 'a-whatsapp-credential-key-long-enough-to-pass',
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

  it('validates DATABASE_URL for the migrate and seed scripts', () => {
    expect(loadDatabaseConfig({ DATABASE_URL: 'postgres://user:pass@localhost:5432/db' }).DATABASE_URL).toBe(
      'postgres://user:pass@localhost:5432/db',
    );
  });

  it('names the missing variable instead of letting pg fail with a SASL error', () => {
    // Before this, migrate handed undefined to pg and pg answered
    // "SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string".
    let message = '';
    try {
      loadDatabaseConfig({});
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('DATABASE_URL is missing');
    expect(message).toContain('repo-root .env');
    expect(message).not.toContain('SASL');
    expect(message).not.toContain('DrizzleQueryError');
    expect(message).not.toContain('ZodError');
  });

  it('does not demand the API secrets to run a migration', () => {
    const cfg = loadDatabaseConfig({ DATABASE_URL: 'postgres://user:pass@localhost:5432/db' });
    expect(cfg.DATABASE_POOL_MAX).toBe(10);
    expect(Object.keys(cfg).sort()).toEqual(['DATABASE_POOL_MAX', 'DATABASE_URL']);
  });

  it('throws a plain Error, not a ZodError', () => {
    const err = failure({});
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ZodError);
  });
});

describe('API_PUBLIC_URL default', () => {
  it('points at the port this process listens on when none is set', () => {
    const cfg = loadConfig({ ...valid, PORT: '4000' });
    expect(cfg.API_PUBLIC_URL).toBe('http://127.0.0.1:4000');
  });

  it('keeps an explicit public URL', () => {
    const cfg = loadConfig({ ...valid, API_PUBLIC_URL: 'https://api.oktomart.com' });
    expect(cfg.API_PUBLIC_URL).toBe('https://api.oktomart.com');
  });
});
