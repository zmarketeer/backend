import { createHash, createHmac } from 'node:crypto';

export interface PresignConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** R2 and most S3-compatible stores address the bucket in the path, not the host. */
  forcePathStyle?: boolean;
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
const uriEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

interface SignRequest {
  cfg: PresignConfig;
  method: 'PUT' | 'GET' | 'HEAD' | 'DELETE';
  canonicalUri: string;
  extra?: Record<string, string>;
  expiresIn: number;
  now: Date;
}

/** One signed request, whichever shape the caller needs. The three public functions below are the only
 *  callers, so the signing rules live in one place and a new shape cannot quietly sign differently. */
function sign(req: SignRequest) {
  const { cfg, method, canonicalUri, extra = {}, expiresIn, now } = req;
  const host = new URL(cfg.endpoint).host;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;

  const params: Record<string, string> = {
    ...extra,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresIn),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(params[k])}`)
    .join('&');

  const canonicalRequest = [method, canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const signingKey = hmac(hmac(hmac(hmac(`AWS4${cfg.secretKey}`, dateStamp), cfg.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const base = new URL(cfg.endpoint);
  const url = `${base.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  return { url, expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() };
}

/** AWS SigV4 query presign, path style, for any S3-compatible store (Cloudflare R2 included).
 *  HEAD is signed the same way as GET: the signature covers the method, so a HEAD URL reads the
 *  object's own headers (its size and type) without pulling the bytes down. */
export function presignUrl(
  cfg: PresignConfig,
  method: 'PUT' | 'GET' | 'HEAD',
  key: string,
  options: { expiresIn?: number; now?: Date } = {},
): { url: string; key: string; method: 'PUT' | 'GET' | 'HEAD'; expiresAt: string } {
  const { expiresIn = 900, now = new Date() } = options;
  const canonicalUri = `/${cfg.bucket}/${key.split('/').map(uriEncode).join('/')}`;
  const { url, expiresAt } = sign({ cfg, method, canonicalUri, expiresIn, now });
  return { url, key, method, expiresAt };
}

/**
 * The bucket itself, signed for a list.
 *
 * Listing is a GET on the bucket with `list-type=2`, and it is the only way to find out what a prefix
 * already holds, which is what retention needs. Same signer as everything else, so a listing cannot be the
 * one request that is signed by hand.
 */
export function presignList(cfg: PresignConfig, prefix: string, expiresIn = 900, now = new Date()) {
  const query: Record<string, string> = { 'list-type': '2' };
  if (prefix) query.prefix = prefix;
  const { url, expiresAt } = sign({ cfg, method: 'GET', canonicalUri: `/${cfg.bucket}`, extra: query, expiresIn, now });
  return { url, expiresAt };
}

/** Deleting an object, signed the same way. A retention rule that cannot delete is a rule that keeps
 *  everything and calls it a policy. */
export function presignDelete(cfg: PresignConfig, key: string, expiresIn = 900, now = new Date()) {
  const canonicalUri = `/${cfg.bucket}/${key.split('/').map(uriEncode).join('/')}`;
  const { url, expiresAt } = sign({ cfg, method: 'DELETE', canonicalUri, expiresIn, now });
  return { url, key, expiresAt };
}
