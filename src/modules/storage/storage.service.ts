import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { loadConfig } from '../../config.js';
import { localDir, localDownloadUrl, localUploadUrl } from './local-storage.js';
import { objectUrl, presignUrl, type PresignConfig } from './presign.js';

// A transfer receipt is usually a PDF, so the upload path has to take one.
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'video/mp4', 'video/quicktime'];

/**
 * The brand a key belongs to: every key this API mints is `brands/<brandId>/<area>/<object>`. Exported
 * because the rule is worth testing on its own, without a signed URL in the way.
 */
const KEY_BRAND = /^brands\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;

export function brandOfKey(key: string): string | null {
  return KEY_BRAND.exec(key)?.[1]?.toLowerCase() ?? null;
}

@Injectable()
export class StorageService {
  private cfg(): PresignConfig | null {
    const env = loadConfig();
    if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY || !env.S3_SECRET_KEY) return null;
    return {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
      publicBaseUrl: env.S3_PUBLIC_BASE_URL,
    };
  }

  /** Presigned upload for coverage media. Keys are namespaced by brand and random suffix. */
  upload(brandId: string, input: { fileName: string; contentType: string }) {
    const cfg = this.cfg();
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      if (!ALLOWED.includes(input.contentType)) throw new BadRequestException(`Unsupported content type: ${input.contentType}`);
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
      const key = `brands/${brandId}/coverage/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
      const expiresAt = Date.now() + 900_000;
      return { url: localUploadUrl(key, expiresAt), key, method: 'PUT' as const, expiresAt };
    }
    if (!ALLOWED.includes(input.contentType)) throw new BadRequestException(`Unsupported content type: ${input.contentType}`);
    const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
    const key = `brands/${brandId}/coverage/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
    return presignUrl(cfg, 'PUT', key, 900);
  }

  /**
   * A URL for one brand's object, and only that brand's.
   *
   * The key is the authorization, because every key this API mints starts with `brands/<brandId>/`.
   * Without this check the endpoint handed a signed URL to anybody who could name a key, and keys are
   * not secret: one travels in every coverage row and every payment receipt the API returns. A key
   * that names no brand at all is refused rather than trusted, because an object with no owner is an
   * object nobody can be shown to own.
   */
  downloadForBrand(brandId: string, key: string) {
    const owner = brandOfKey(key);
    if (!owner || owner !== brandId.toLowerCase()) throw new NotFoundException('No such object');
    return this.download(key);
  }

  /**
   * A URL a screen can render. With a public object host configured the object is served straight
   * from it; without one every read is a short-lived signed URL, which is the private-bucket path.
   */
  download(key: string) {
    const cfg = this.cfg();
    if (!cfg) {
      if (!localDir()) throw new BadRequestException('Object storage is not configured');
      const expiresAt = Date.now() + 300_000;
      return { url: localDownloadUrl(key, expiresAt), key, method: 'GET' as const, expiresAt, public: false };
    }
    const publicUrl = objectUrl(cfg, key);
    if (publicUrl) return { url: publicUrl, key, method: 'GET' as const, expiresAt: null, public: true };
    return { ...presignUrl(cfg, 'GET', key, 300), public: false };
  }
}
