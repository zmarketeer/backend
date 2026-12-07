import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).default(10),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(16),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().default(900),
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().default(2592000),
  // Plain S3 against any compatible store: Cloudflare R2 in production, never a local container.
  S3_ENDPOINT: z.string().default(''),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().default(''),
  S3_ACCESS_KEY: z.string().default(''),
  S3_SECRET_KEY: z.string().default(''),
  S3_FORCE_PATH_STYLE: z.string().default('true'),
  // Public object host (R2 custom domain or r2.dev). Empty means every read is a signed URL.
  S3_PUBLIC_BASE_URL: z.string().default(''),
  CENTRIFUGO_API_URL: z.string().default('http://localhost:8000/api'),
  CENTRIFUGO_API_KEY: z.string().default(''),
  CENTRIFUGO_TOKEN_SECRET: z.string().default(''),
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return schema.parse(env);
}
