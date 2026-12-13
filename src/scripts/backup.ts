/**
 * The nightly database backup: dump, upload, prune.
 *
 * Runs as its own process from the api image (a Coolify scheduled task), so nothing about it depends on the
 * API being healthy or on a person remembering. It does three things and refuses to pretend any of them
 * worked:
 *
 *   1. pg_dump the database in the custom format, gzipped, into a temporary file;
 *   2. PUT it into the object store under db-backups/<date>.dump.gz, signed with the same signer the app
 *      uses for every other object;
 *   3. list db-backups/ and delete anything older than the retention window, so the bucket does not grow
 *      forever and a 14-day policy is a thing that happens rather than a thing that is written down.
 *
 * Any failure exits non-zero and says which step failed. A backup that quietly did not happen is worse than
 * no backup, because it is believed.
 */
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { presignDelete, presignList, presignUrl } from '../modules/storage/presign.js';

export { BACKUP_PREFIX, RETENTION_DAYS, backupKey, expiredKeys } from './backup-lib.js';
import { BACKUP_PREFIX, RETENTION_DAYS, backupKey, dumpDatabase, expiredKeys, log } from './backup-lib.js';

async function put(url: string, file: string) {
  // The whole file in memory rather than a stream: a dump of this database is well under a megabyte, and a
  // streamed body needs a length up front or the signature does not match what arrives.
  const body = await readFile(file);
  const res = await fetch(url, { method: 'PUT', body, headers: { 'content-length': String(body.length) } });
  if (!res.ok) throw new Error(`upload failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

async function prune(cfg: { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string; forcePathStyle: boolean }, now: Date) {
  const listing = await fetch(presignList(cfg, BACKUP_PREFIX).url);
  if (!listing.ok) throw new Error(`listing failed ${listing.status}: ${(await listing.text()).slice(0, 300)}`);
  const xml = await listing.text();
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const expired = expiredKeys(xml, cutoff);
  const deleted: string[] = [];
  for (const key of expired) {
    const res = await fetch(presignDelete(cfg, key).url, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`delete ${key} failed ${res.status}`);
    deleted.push(key);
  }
  return deleted;
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.S3_ENDPOINT || !cfg.S3_BUCKET || !cfg.S3_ACCESS_KEY || !cfg.S3_SECRET_KEY) {
    throw new Error('the object store is not configured: S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY are all required');
  }
  const now = new Date();
  const key = backupKey(now);
  const file = join(tmpdir(), `backup-${now.getTime()}.dump.gz`);
  const store = {
    endpoint: cfg.S3_ENDPOINT,
    region: cfg.S3_REGION,
    bucket: cfg.S3_BUCKET,
    accessKey: cfg.S3_ACCESS_KEY,
    secretKey: cfg.S3_SECRET_KEY,
    forcePathStyle: cfg.S3_FORCE_PATH_STYLE !== 'false',
  };
  try {
    const bytes = await dumpDatabase({ databaseUrl: cfg.DATABASE_URL, target: file });
    log('dumped', { key, bytes });
    await put(presignUrl(store, 'PUT', key, 900, now).url, file);
    log('uploaded', { key, bytes, bucket: store.bucket });
    const deleted = await prune(store, now);
    log('pruned', { deleted, retentionDays: RETENTION_DAYS });
  } finally {
    await unlink(file).catch(() => undefined);
  }
}

// This file is a program, not a library: it always runs. The rules it follows are in backup-lib.ts, which is
// what the tests import, so nothing here has to guess whether it was executed or imported.
main().catch((error: Error) => {
  log('failed', { message: error?.message ?? String(error) });
  // Not process.exit(1). With stdout on a pipe the line above can be lost when the process exits first, and
  // that line is the only thing that makes a failed backup actionable. Setting the exit code lets the write
  // land and still fails the run: a backup that fails has to say so, and has to be a failure to whoever ran it.
  process.exitCode = 1;
});
