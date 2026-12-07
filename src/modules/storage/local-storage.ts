import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';

import { loadConfig } from '../../config.js';

/**
 * The filesystem driver, for a stack with no object store. It exists so the upload path can be run
 * end to end instead of only typechecked; production uses S3 and never touches this.
 *
 * It is mounted as middleware rather than as a controller on purpose: the OpenAPI document requires
 * every route to declare a JSON body, a response and a query, and a route whose body is a receipt's
 * raw bytes has none of those. An infrastructure endpoint that serves bytes is not part of the API
 * surface a client is generated from.
 */
export const LOCAL_PREFIX = '/v1/storage/local';

export function localDir(): string | null {
  const dir = loadConfig().STORAGE_LOCAL_DIR;
  return dir ? dir : null;
}

function token(method: 'PUT' | 'GET', key: string, expiresAt: number) {
  return createHmac('sha256', loadConfig().JWT_SECRET).update(`${method}:${key}:${expiresAt}`).digest('hex');
}

export function verifyLocalToken(method: 'PUT' | 'GET', key: string, expiresAt: number, given: string) {
  if (!given || !Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;
  const expected = Buffer.from(token(method, key, expiresAt), 'utf8');
  const actual = Buffer.from(given, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** A key resolved inside the storage root, refusing anything that tries to climb out of it. */
export function localPath(key: string) {
  const dir = localDir();
  if (!dir) throw new Error('Local storage is not configured');
  const root = normalize(dir);
  const full = normalize(join(root, key));
  if (full !== root && !full.startsWith(root + sep)) throw new Error('Invalid key');
  return full;
}

export async function localWrite(key: string, body: Buffer) {
  const path = localPath(key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

export function localRead(key: string) {
  return readFile(localPath(key));
}

const apiBase = () => loadConfig().API_PUBLIC_URL.replace(/\/+$/, '');
const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/');

export function localUploadUrl(key: string, expiresAt: number) {
  return `${apiBase()}${LOCAL_PREFIX}/${encodeKey(key)}?expires=${expiresAt}&token=${token('PUT', key, expiresAt)}`;
}

export function localDownloadUrl(key: string, expiresAt: number) {
  return `${apiBase()}${LOCAL_PREFIX}/${encodeKey(key)}?expires=${expiresAt}&token=${token('GET', key, expiresAt)}`;
}
