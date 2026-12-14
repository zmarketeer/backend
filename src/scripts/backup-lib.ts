import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

/**
 * The nightly backup's rules, kept apart from the program that runs it.
 *
 * These are the decisions that make the job honest: what key a dump is stored under, and what is old enough
 * to delete. They live here so they can be tested without a database or a bucket, and so the program below
 * can simply run rather than argue about whether it was imported or executed.
 */
export const RETENTION_DAYS = 14;
export const BACKUP_PREFIX = 'db-backups/';

/** The key a dump for this moment is stored under. Date and time, so two runs in one day cannot collide. */
export const backupKey = (at: Date) => `${BACKUP_PREFIX}${at.toISOString().replace(/[:.]/g, '-')}.dump.gz`;

/**
 * Which keys in a listing are past the retention window.
 *
 * It reads the LastModified of each object and compares it with a cutoff. Anything the listing returns that
 * is not a backup key is left alone: the bucket also holds receipts and coverage images.
 */
export function expiredKeys(xml: string, cutoff: Date, prefix = BACKUP_PREFIX): string[] {
  const out: string[] = [];
  for (const block of xml.split('<Contents>').slice(1)) {
    const key = /<Key>([^<]+)<\/Key>/.exec(block)?.[1];
    const lastModified = /<LastModified>([^<]+)<\/LastModified>/.exec(block)?.[1];
    if (!key || !lastModified || !key.startsWith(prefix)) continue;
    if (new Date(lastModified).getTime() < cutoff.getTime()) out.push(key);
  }
  return out;
}

/** The newest key in a listing: the dump a restore tonight would actually use. */
export function newestKey(xml: string, prefix = BACKUP_PREFIX): string | null {
  let best: { key: string; at: number } | null = null;
  for (const block of xml.split('<Contents>').slice(1)) {
    const key = /<Key>([^<]+)<\/Key>/.exec(block)?.[1];
    const lastModified = /<LastModified>([^<]+)<\/LastModified>/.exec(block)?.[1];
    if (!key || !lastModified || !key.startsWith(prefix)) continue;
    const at = new Date(lastModified).getTime();
    if (!best || at > best.at) best = { key, at };
  }
  return best?.key ?? null;
}

/** The connection string for another database on the same server. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** The tables a restore has to get right for the platform to be the platform: people, money, and the record
 *  of what happened. A count that differs here is a restore that lost something, not a cosmetic difference. */
export const COMPARED_TABLES = [
  'users',
  'organizations',
  'brands',
  'campaigns',
  'invitations',
  'settlements',
  'campaign_payments',
  'brand_ledger_entries',
  'withdrawals',
  'audit_events',
] as const;

/** One JSON line per event, so a scheduler's log is readable and a person can see which step failed. */
export const log = (event: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...detail }));

/** Enough of a child process to read its output and wait for its exit, so a test can stand in for pg_dump. */
export type DumpChild = {
  stdout: Readable | null;
  stderr: Readable | null;
  on(event: 'close', listener: (code: number | null) => void): unknown;
};

export type SpawnDump = (command: string, args: string[]) => DumpChild;

const spawnPgDump: SpawnDump = (command, args) =>
  spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] }) as unknown as DumpChild;

/**
 * pg_dump the database into `target`, gzipped, and answer how many bytes were written.
 *
 * The exit is watched from the moment the process exists, before anything is read from it. pg_dump can refuse
 * a database and close its pipes in the same tick it starts - a server-version mismatch does exactly that -
 * and a listener attached after the pipeline finishes is attached to an event that already fired. The program
 * then waits forever for a process that is already gone, writes nothing, and exits 0: that is how a failed
 * dump reported success on 2026-12-13. Attaching first costs nothing and makes the failure reachable.
 */
export async function dumpDatabase(opts: {
  databaseUrl: string;
  target: string;
  spawn?: SpawnDump;
}): Promise<number> {
  const spawnDump = opts.spawn ?? spawnPgDump;
  const child = spawnDump('pg_dump', [
    '--format=custom',
    '--no-owner',
    '--no-acl',
    `--dbname=${opts.databaseUrl}`,
  ]);
  if (!child.stdout || !child.stderr) throw new Error('pg_dump started without its output pipes');
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  await pipeline(child.stdout, createGzip(), createWriteStream(opts.target));
  const code = await exited;
  if (code !== 0) throw new Error(`pg_dump exited ${code}: ${stderr.slice(0, 500)}`);
  const { size } = await stat(opts.target);
  if (size === 0) throw new Error('pg_dump produced an empty file');
  return size;
}

/** The object store settings a backup needs: the same account, a bucket of its own. */
export type BackupStoreConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle: boolean;
};

export type BackupStoreInput = {
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_BUCKET: string;
  S3_FORCE_PATH_STYLE?: string;
  BACKUP_S3_BUCKET?: string;
  BACKUP_S3_ACCESS_KEY?: string;
  BACKUP_S3_SECRET_KEY?: string;
};

/**
 * The bucket a dump may be written to, or a refusal.
 *
 * S3_BUCKET is the asset bucket and it is served by a public custom domain. A dump written there is a public
 * dump: on 2026-12-14 two of them sat behind assets.oktomart.com for a couple of hours before anyone noticed,
 * which is the whole database readable by URL. So the backup bucket is named separately and required. There is
 * no default and no fallback: if it is missing, or if it is the asset bucket, the run fails and says so. A
 * backup that does not happen is recoverable; a backup that is published is not.
 */
export function backupStore(cfg: BackupStoreInput): BackupStoreConfig {
  if (!cfg.S3_ENDPOINT) {
    throw new Error('the object store is not configured: S3_ENDPOINT is required');
  }
  const accessKey = (cfg.BACKUP_S3_ACCESS_KEY ?? '').trim();
  const secretKey = (cfg.BACKUP_S3_SECRET_KEY ?? '').trim();
  if (!accessKey || !secretKey) {
    throw new Error(
      'no backup credential is configured: set BACKUP_S3_ACCESS_KEY and BACKUP_S3_SECRET_KEY to a key pair that ' +
        'can write only the backup bucket. They are deliberately not defaulted to S3_ACCESS_KEY/S3_SECRET_KEY, ' +
        'which can write the publicly served asset bucket.',
    );
  }
  const bucket = (cfg.BACKUP_S3_BUCKET ?? '').trim();
  if (!bucket) {
    throw new Error(
      'no backup bucket is configured: set BACKUP_S3_BUCKET to a bucket with no public domain. ' +
        'It is deliberately not defaulted to S3_BUCKET, which is served publicly.',
    );
  }
  if (bucket === cfg.S3_BUCKET.trim()) {
    throw new Error(
      `refusing to write a database dump to ${bucket}: that is the asset bucket, and it is served by a public domain. ` +
        'Set BACKUP_S3_BUCKET to a private bucket.',
    );
  }
  return {
    endpoint: cfg.S3_ENDPOINT,
    region: cfg.S3_REGION,
    bucket,
    accessKey,
    secretKey,
    forcePathStyle: cfg.S3_FORCE_PATH_STYLE !== 'false',
  };
}
