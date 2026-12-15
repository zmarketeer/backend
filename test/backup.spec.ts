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
  verifyBackupLanded,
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
    S3_ACCESS_KEY: 'AK',
    S3_SECRET_KEY: 'SK',
    S3_FORCE_PATH_STYLE: 'true',
    BACKUP_S3_BUCKET: 'oktomart-backups',
  };

  it('uses the bucket named for backups, never the asset bucket', () => {
    const store = backupStore(env);
    expect(store.bucket).toBe('oktomart-backups');
    expect(store.bucket).not.toBe(env.S3_BUCKET);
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

  it('still needs the credentials', () => {
    expect(() => backupStore({ ...env, S3_SECRET_KEY: '' })).toThrow(/object store is not configured/);
  });
});

describe('the dump is verified in the bucket it was meant for', () => {
  const cfg = {
    S3_ENDPOINT: store.endpoint,
    S3_REGION: store.region,
    S3_BUCKET: 'oktomart-assets',
    S3_ACCESS_KEY: 'AK',
    S3_SECRET_KEY: 'SK',
    BACKUP_S3_BUCKET: 'internal-storage',
  };
  const key = 'db-backups/2026-12-15T01-00-00-000Z.dump.gz';

  it('heads the key in the intended bucket, through a request of its own', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(String(url));
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const result = await verifyBackupLanded({ cfg, key, fetchImpl });
    expect(result.bucket).toBe('internal-storage');
    // The check is not the writer approving itself: it addresses the intended bucket, not the asset one.
    expect(seen[0]).toContain('/internal-storage/');
    expect(seen[0]).not.toContain('oktomart-assets');
  });

  it('fails when the key is not in the intended bucket, and names that bucket', async () => {
    const fetchImpl = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    await expect(verifyBackupLanded({ cfg, key, fetchImpl })).rejects.toThrow(/internal-storage/);
  });

  it('fails when the store refuses the read rather than treating a refusal as presence', async () => {
    const fetchImpl = (async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
    await expect(verifyBackupLanded({ cfg, key, fetchImpl })).rejects.toThrow(/answered 403/);
  });

  it('refuses to check at all when no backup bucket is configured', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    await expect(verifyBackupLanded({ cfg: { ...cfg, BACKUP_S3_BUCKET: '' }, key, fetchImpl })).rejects.toThrow(
      /no backup bucket/,
    );
    // No request is made to a bucket nobody named: the refusal happens before the network.
    expect(called).toBe(0);
  });

  it('refuses when the backup bucket is the public asset bucket', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    await expect(
      verifyBackupLanded({ cfg: { ...cfg, BACKUP_S3_BUCKET: 'oktomart-assets' }, key, fetchImpl }),
    ).rejects.toThrow(/asset bucket/);
    expect(called).toBe(0);
  });
});
