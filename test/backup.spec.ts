import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  backupKey,
  backupStore,
  COMPARED_TABLES,
  dumpDatabase,
  expiredKeys,
  newestKey,
  RETENTION_DAYS,
  type DumpChild,
  type SpawnDump,
  withDatabase,
} from '../src/scripts/backup-lib.js';
import { presignDelete, presignList, presignUrl } from '../src/modules/storage/presign.js';

/**
 * The nightly backup's rules, without a database or a bucket.
 *
 * The two things that decide whether the job is honest are what it writes and what it deletes, so both are
 * pure functions and both are tested here: a key that cannot collide, and a retention rule that deletes by
 * the object's own last-modified date rather than by whatever the name looks like.
 */
const store = {
  endpoint: 'https://account.r2.cloudflarestorage.com',
  region: 'auto',
  bucket: 'oktomart',
  accessKey: 'AK',
  secretKey: 'SK',
  forcePathStyle: true,
};

describe('the backup key', () => {
  it('carries the date and the time under one prefix, so two runs in a day cannot overwrite each other', () => {
    const first = backupKey(new Date('2026-12-14T01:00:00.000Z'));
    const second = backupKey(new Date('2026-12-14T13:00:00.000Z'));
    expect(first).toBe('db-backups/2026-12-14T01-00-00-000Z.dump.gz');
    expect(second).not.toBe(first);
    expect(first.startsWith('db-backups/')).toBe(true);
  });
});

describe('retention', () => {
  const listing = (entries: { key: string; at: string }[]) =>
    ['<?xml version="1.0"?><ListBucketResult>', ...entries.map((e) => `<Contents><Key>${e.key}</Key><LastModified>${e.at}</LastModified><Size>1</Size></Contents>`), '</ListBucketResult>'].join('');

  it('deletes what is past the window and keeps what is inside it', () => {
    const now = new Date('2026-12-14T01:00:00Z');
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86_400_000);
    const xml = listing([
      { key: 'db-backups/2026-11-01T01-00-00-000Z.dump.gz', at: '2026-11-01T01:00:00.000Z' },
      { key: 'db-backups/2026-12-10T01-00-00-000Z.dump.gz', at: '2026-12-10T01:00:00.000Z' },
    ]);
    expect(expiredKeys(xml, cutoff)).toEqual(['db-backups/2026-11-01T01-00-00-000Z.dump.gz']);
  });

  it('leaves anything that is not a backup alone, and deletes nothing when the window is not reached', () => {
    const cutoff = new Date('2026-12-01T00:00:00Z');
    const xml = listing([
      { key: 'brands/abc/coverage/1-receipt.png', at: '2020-01-01T00:00:00.000Z' },
      { key: 'db-backups/2026-12-13T01-00-00-000Z.dump.gz', at: '2026-12-13T01:00:00.000Z' },
    ]);
    expect(expiredKeys(xml, cutoff)).toEqual([]);
  });

  it('is 14 days', () => {
    expect(RETENTION_DAYS).toBe(14);
  });
});

describe('the signed requests', () => {
  it('signs a put, a list and a delete, each with its own method in the signature', () => {
    const put = presignUrl(store, 'PUT', 'db-backups/x.dump.gz');
    expect(put.url).toContain('X-Amz-Signature=');
    expect(put.url).toContain('/oktomart/db-backups/x.dump.gz');

    const list = presignList(store, 'db-backups/');
    // A listing is a GET on the bucket itself, carrying list-type=2 and the prefix.
    expect(list.url).toMatch(/\/oktomart\?/);
    expect(list.url).toContain('list-type=2');
    expect(list.url).toContain('prefix=db-backups%2F');

    const del = presignDelete(store, 'db-backups/x.dump.gz');
    expect(del.url).toContain('/oktomart/db-backups/x.dump.gz');
    // The signature covers the method, so the same key signs differently for a delete than for a put.
    expect(del.url).not.toBe(put.url);
  });
});

/**
 * The dump itself, with pg_dump stood in for.
 *
 * This is the defect that made the job lie: pg_dump refuses a newer server and closes its pipes immediately,
 * the program attached its exit listener after the pipeline had already finished, waited for an event that
 * had already happened, wrote nothing and exited 0. Without the fix the first test below does not fail - it
 * never finishes.
 */
describe('the dump', () => {
  const fakePgDump = (code: number | null, bytes: string, stderrText = ''): SpawnDump => {
    return (command: string, args: string[]) => {
      expect(command).toBe('pg_dump');
      expect(args).toContain('--format=custom');
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setImmediate(() => {
        if (stderrText) child.stderr.write(stderrText);
        child.stdout.end(bytes);
        child.stderr.end();
        child.emit('close', code);
      });
      return child as unknown as DumpChild;
    };
  };

  const scratch = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backup-spec-'));
    return { dir, target: join(dir, 'dump.gz'), done: () => rm(dir, { recursive: true, force: true }) };
  };

  it('fails the run when pg_dump refuses the server, even though it closes before anything is read', async () => {
    const { target, done } = await scratch();
    try {
      await expect(
        dumpDatabase({
          databaseUrl: 'postgres://user:pw@db:5432/app',
          target,
          spawn: fakePgDump(1, '', 'pg_dump: error: aborting because of server version mismatch'),
        }),
      ).rejects.toThrow(/pg_dump exited 1: pg_dump: error: aborting because of server version mismatch/);
    } finally {
      await done();
    }
  }, 10_000);

  it('answers the bytes it wrote when the dump succeeds', async () => {
    const { target, done } = await scratch();
    try {
      const bytes = await dumpDatabase({
        databaseUrl: 'postgres://user:pw@db:5432/app',
        target,
        spawn: fakePgDump(0, 'a dump'),
      });
      expect(bytes).toBeGreaterThan(0);
      expect((await readFile(target)).length).toBe(bytes);
    } finally {
      await done();
    }
  }, 10_000);
});

describe('the rehearsal', () => {
  const listing = (entries: { key: string; at: string }[]) =>
    ['<ListBucketResult>', ...entries.map((e) => `<Contents><Key>${e.key}</Key><LastModified>${e.at}</LastModified></Contents>`), '</ListBucketResult>'].join('');

  it('rehearses from the newest dump, because that is the one a restore tonight would use', () => {
    const xml = listing([
      { key: 'db-backups/2026-12-12T01-00-00-000Z.dump.gz', at: '2026-12-12T01:00:00.000Z' },
      { key: 'db-backups/2026-12-13T01-00-00-000Z.dump.gz', at: '2026-12-13T01:00:00.000Z' },
      { key: 'brands/abc/coverage/1-receipt.png', at: '2026-12-13T02:00:00.000Z' },
    ]);
    expect(newestKey(xml)).toBe('db-backups/2026-12-13T01-00-00-000Z.dump.gz');
    expect(newestKey(listing([]))).toBeNull();
  });

  it('points the same connection string at the scratch database and leaves the rest of it alone', () => {
    const parsed = new URL(withDatabase('postgres://user:pass@infra-postgres:5432/zmarketeer', 'rehearsal_1'));
    expect(parsed.pathname).toBe('/rehearsal_1');
    expect(parsed.host).toBe('infra-postgres:5432');
    expect(parsed.username).toBe('user');
  });

  it('compares the tables that hold people, money and the record of what happened', () => {
    expect(COMPARED_TABLES).toContain('settlements');
    expect(COMPARED_TABLES).toContain('brand_ledger_entries');
    expect(COMPARED_TABLES).toContain('campaign_payments');
    expect(COMPARED_TABLES).toContain('audit_events');
  });
});

/**
 * The bucket a dump is allowed to be written to.
 *
 * This is the guard for 2026-12-14: the job wrote two dumps into the asset bucket, which is served by
 * assets.oktomart.com, and they were readable by URL until someone looked. A missing backup is recoverable; a
 * published one is not. So the bucket is named explicitly, and the asset bucket is refused by name.
 */
describe('the bucket a dump may be written to', () => {
  const env = {
    S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
    S3_REGION: 'auto',
    S3_BUCKET: 'oktomart-assets',
    S3_ACCESS_KEY: 'ASSET-AK',
    S3_SECRET_KEY: 'ASSET-SK',
    S3_FORCE_PATH_STYLE: 'true',
    BACKUP_S3_BUCKET: 'internal-storage',
    BACKUP_S3_ACCESS_KEY: 'BACKUP-AK',
    BACKUP_S3_SECRET_KEY: 'BACKUP-SK',
  };

  it('uses the bucket and the credential named for backups, never the asset ones', () => {
    const store = backupStore(env);
    expect(store.bucket).toBe('internal-storage');
    expect(store.bucket).not.toBe(env.S3_BUCKET);
    // The asset credential can write a publicly served bucket; the backup must not be able to.
    expect(store.accessKey).toBe('BACKUP-AK');
    expect(store.secretKey).toBe('BACKUP-SK');
    expect(store.accessKey).not.toBe(env.S3_ACCESS_KEY);
  });

  it('refuses when the backup credential is missing, rather than falling back to the asset key pair', () => {
    expect(() => backupStore({ ...env, BACKUP_S3_ACCESS_KEY: '' })).toThrow(/no backup credential is configured/);
    expect(() => backupStore({ ...env, BACKUP_S3_SECRET_KEY: '  ' })).toThrow(/no backup credential is configured/);
    const without: Record<string, string> = { ...env };
    delete without.BACKUP_S3_ACCESS_KEY;
    delete without.BACKUP_S3_SECRET_KEY;
    expect(() => backupStore(without as unknown as Parameters<typeof backupStore>[0])).toThrow(
      /no backup credential is configured/,
    );
  });

  it('refuses when no backup bucket is named, rather than falling back to the asset bucket', () => {
    expect(() => backupStore({ ...env, BACKUP_S3_BUCKET: '' })).toThrow(/no backup bucket is configured/);
    expect(() => backupStore({ ...env, BACKUP_S3_BUCKET: '   ' })).toThrow(/no backup bucket is configured/);
    const without: Record<string, string> = { ...env };
    delete without.BACKUP_S3_BUCKET;
    expect(() => backupStore(without as unknown as Parameters<typeof backupStore>[0])).toThrow(
      /no backup bucket is configured/,
    );
  });

  it('refuses the asset bucket even when it is the one named', () => {
    expect(() => backupStore({ ...env, BACKUP_S3_BUCKET: 'oktomart-assets' })).toThrow(
      /refusing to write a database dump to oktomart-assets: that is the asset bucket/,
    );
  });

  it('still needs the endpoint', () => {
    expect(() => backupStore({ ...env, S3_ENDPOINT: '' })).toThrow(/object store is not configured/);
  });
});
