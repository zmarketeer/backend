import { BadRequestException, Injectable } from '@nestjs/common';
import { loadConfig } from '../../config.js';
import { presignUrl, type PresignConfig } from './presign.js';

const ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime'];

@Injectable()
export class StorageService {
  private cfg(): PresignConfig | null {
    const env = loadConfig();
    if (!env.S3_BUCKET || !env.S3_ACCESS_KEY || !env.S3_SECRET_KEY) return null;
    return {
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
    };
  }

  /** Presigned upload for coverage media. Keys are namespaced by brand and random suffix. */
  upload(brandId: string, input: { fileName: string; contentType: string }) {
    const cfg = this.cfg();
    if (!cfg) throw new BadRequestException('Object storage is not configured');
    if (!ALLOWED.includes(input.contentType)) throw new BadRequestException(`Unsupported content type: ${input.contentType}`);
    const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
    const key = `brands/${brandId}/coverage/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
    return presignUrl(cfg, 'PUT', key, 900);
  }

  download(key: string) {
    const cfg = this.cfg();
    if (!cfg) throw new BadRequestException('Object storage is not configured');
    return presignUrl(cfg, 'GET', key, 300);
  }
}
