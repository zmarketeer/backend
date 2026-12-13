/**
 * The backup rehearsal: take last night's real dump, restore it into a scratch database, compare, drop it.
 *
 * A backup nobody has restored is a file. This proves the file the job actually wrote can be turned back into
 * a database, and that the database it turns into holds the same rows the live one does on the tables that
 * matter. It reads the dump from the object store rather than from disk, so it tests the same bytes a restore
 * would have to work from.
 *
 * The scratch database is created with a timestamped name and dropped at the end, in a finally block, so a
 * failed comparison still leaves nothing behind.
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { presignList, presignUrl } from '../modules/storage/presign.js';
import { BACKUP_PREFIX } from './backup.js';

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

const log = (event: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...detail }));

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

async function counts(client: pg.Client, tables: readonly string[]) {
  const out: Record<string, number> = {};
  for (const table of tables) {
    const { rows } = await client.query<{ n: string }>(`select count(*)::text as n from "${table}"`);
    out[table] = Number(rows[0].n);
  }
  return out;
}

async function main() {
  const cfg = loadConfig();
  const store = {
    endpoint: cfg.S3_ENDPOINT,
    region: cfg.S3_REGION,
    bucket: cfg.S3_BUCKET,
    accessKey: cfg.S3_ACCESS_KEY,
    secretKey: cfg.S3_SECRET_KEY,
    forcePathStyle: cfg.S3_FORCE_PATH_STYLE !== 'false',
  };
  const listing = await fetch(presignList(store, BACKUP_PREFIX).url);
  if (!listing.ok) throw new Error(`listing failed ${listing.status}`);
  const key = newestKey(await listing.text());
  if (!key) throw new Error('no backup in the bucket to rehearse from');

  const download = await fetch(presignUrl(store, 'GET', key).url);
  if (!download.ok || !download.body) throw new Error(`download failed ${download.status}`);
  const file = join(tmpdir(), `rehearsal-${Date.now()}.dump`);
  await pipeline(Readable.fromWeb(download.body as never), createGunzip(), createWriteStream(file));
  const { size } = await stat(file);
  log('downloaded', { key, bytes: size });

  const scratch = `rehearsal_${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
  const admin = new pg.Client({ connectionString: withDatabase(cfg.DATABASE_URL, 'postgres') });
  await admin.connect();
  try {
    await admin.query(`create database "${scratch}"`);
    log('created', { scratch });
    const restore = spawn('pg_restore', ['--no-owner', '--no-acl', `--dbname=${withDatabase(cfg.DATABASE_URL, scratch)}`, file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    restore.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const exit = await new Promise<number | null>((resolve) => restore.on('close', resolve));
    // pg_restore exits 1 for warnings that do not lose data (a role that does not exist, an extension already
    // present). The counts below are the real test, so a non-zero exit is reported and then judged by them.
    log('restored', { scratch, exit, stderr: stderr.slice(0, 500) });

    const live = new pg.Client({ connectionString: cfg.DATABASE_URL });
    const copy = new pg.Client({ connectionString: withDatabase(cfg.DATABASE_URL, scratch) });
    await live.connect();
    await copy.connect();
    try {
      const before = await counts(live, COMPARED_TABLES);
      const after = await counts(copy, COMPARED_TABLES);
      const differing = COMPARED_TABLES.filter((table) => before[table] !== after[table]);
      log('compared', { live: before, restored: after, differing });
      if (differing.length) throw new Error(`the restore does not match on: ${differing.join(', ')}`);
      log('rehearsal', { result: 'passed', key, scratch, tables: COMPARED_TABLES.length });
    } finally {
      await live.end();
      await copy.end();
    }
  } finally {
    await admin.query(`drop database if exists "${scratch}" with (force)`).catch(async () => {
      // A connection left open by the comparison would block the drop; the caller is told rather than left
      // believing the scratch database is gone.
      log('scratch-not-dropped', { scratch });
    });
    await admin.end();
    await unlink(file).catch(() => undefined);
  }
}

if (process.argv[1] && process.argv[1].endsWith('backup-rehearsal.js')) {
  main().catch((error: Error) => {
    log('failed', { message: error.message });
    process.exit(1);
  });
}
