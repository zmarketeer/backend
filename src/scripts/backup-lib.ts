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
