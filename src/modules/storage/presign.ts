import { createHash, createHmac } from 'node:crypto';

export interface PresignConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** R2 and most S3-compatible stores address the bucket in the path, not the host. */
  forcePathStyle?: boolean;
  /** When set, objects are read straight from this host instead of a signed URL. */
  publicBaseUrl?: string;
}

/** The object's public URL, or null when no public host is configured. */
export function objectUrl(cfg: Pick<PresignConfig, 'publicBaseUrl'>, key: string): string | null {
  const base = cfg.publicBaseUrl?.trim().replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/${key.split('/').map(uriEncode).join('/')}`;
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
const uriEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS SigV4 query presign, path style, for any S3-compatible store (Cloudflare R2 included).
 *  HEAD is signed the same way as GET: the signature covers the method, so a HEAD URL reads the
 *  object's own headers (its size and type) without pulling the bytes down. */
export function presignUrl(
  cfg: PresignConfig,
  method: 'PUT' | 'GET' | 'HEAD',
  key: string,
  expiresIn = 900,
  now = new Date(),
): { url: string; key: string; method: 'PUT' | 'GET' | 'HEAD'; expiresAt: string } {
  const host = new URL(cfg.endpoint).host;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const canonicalUri = `/${cfg.bucket}/${key.split('/').map(uriEncode).join('/')}`;

  const params: Record<string, string> = {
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
  return { url, key, method, expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString() };
}
