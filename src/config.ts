// Loads the repo-root .env before anything reads process.env. One place, resolved from this
// module's own path, so it works from any working directory inside the repo.
import './env.js';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).default(10),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(16),
  /**
   * The key the WhatsApp link is sealed under, and nothing else.
   *
   * Its own secret on purpose. Sharing JWT_SECRET would tie the two lifecycles together: rotating the
   * session secret would silently kill the WhatsApp link, and the first symptom would be OTPs not
   * arriving, with everyone looking at the WhatsApp code rather than at a rotation three days earlier.
   * The reverse matters as much: a problem with a stored WhatsApp credential must never tempt anyone to
   * touch the secret that signs every session.
   *
   * Required, with no fallback. A deployment without it fails at boot rather than sealing under
   * whatever happens to be around, because a link sealed under a guessed key is a link that opens for
   * whoever guesses next.
   */
  WHATSAPP_CREDENTIAL_KEY: z.string().min(32),
  /**
   * The numbers WhatsApp may actually reach: digits only, comma-separated.
   *
   * Empty by default, which reaches nobody. A message to a phone number is a message to a person, so the
   * list is the gate and it starts empty on purpose: shipping a channel is not the same decision as
   * dialling a number, and the two must not be made in one deploy. Everything else falls back to email,
   * exactly as the platform did before this channel existed.
   */
  WHATSAPP_ALLOWLIST: z.string().default(''),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().default(900),
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().default(2592000),
  // Plain S3 against any compatible store: Cloudflare R2 in production, never a local container.
  S3_ENDPOINT: z.string().default(''),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().default(''),
  S3_ACCESS_KEY: z.string().default(''),
  S3_SECRET_KEY: z.string().default(''),
  S3_FORCE_PATH_STYLE: z.string().default('true'),
  // A second bucket for files that belong to one brand or one conversation: receipts, coverage
  // media, chat attachments. Empty keeps every object in S3_BUCKET, which is how it worked before
  // this existed. Set, those writes go here and reads are signed against it.
  S3_PRIVATE_DATA_BUCKET: z.string().default(''),
  // Where the nightly database backup is written. Deliberately NOT S3_BUCKET: that one is served by a public
  // custom domain (assets.oktomart.com), so a dump written there is a public dump. Empty means no backup
  // runs - the script refuses rather than falling back to the asset bucket.
  BACKUP_S3_BUCKET: z.string().default(''),
  // A filesystem driver for stacks with no object store: uploads land under this directory and are
  // served back by the API itself through signed URLs. Production uses S3; this exists so the
  // upload path can be run end to end locally instead of only typechecked.
  STORAGE_LOCAL_DIR: z.string().default(''),
  // Where this API is reachable, so a local-driver URL points back at the process that serves it.
  // Empty means "the port this process listens on", filled in by loadConfig so the two cannot drift.
  API_PUBLIC_URL: z.string().default(''),
  // 8001 is the port compose publishes for a host-run API; inside the compose network the
  // service is reachable at http://centrifugo:8000/api and every compose file sets it explicitly.
  CENTRIFUGO_API_URL: z.string().default('http://localhost:8001/api'),
  CENTRIFUGO_API_KEY: z.string().default(''),
  CENTRIFUGO_TOKEN_SECRET: z.string().default(''),
  // Where a browser or the app opens the socket. The API talks to CENTRIFUGO_API_URL inside the
  // compose network, which no client can reach, so the public host is its own value. Empty means the
  // surfaces read over HTTP alone: a deployment without a public host is a chat without live updates,
  // not a broken one.
  CENTRIFUGO_WS_URL: z.string().default(''),
  // Push, through FCM HTTP v1. The service account can be supplied whole (the contents of the JSON
  // file) or as the three values it is made of, which is the shape a secret form can collect. A
  // deployment with none of them is a build without push, not a crash: every send path says so.
  PUSH_FCM_SERVICE_ACCOUNT_JSON: z.string().default(''),
  PUSH_FCM_PROJECT_ID: z.string().default(''),
  PUSH_FCM_CLIENT_EMAIL: z.string().default(''),
  // A PEM pasted into an environment variable arrives with its newlines escaped; both forms are read.
  PUSH_FCM_PRIVATE_KEY: z.string().default(''),
  // iOS rides the same FCM project, which only reaches APNs once the project holds an APNs auth key.
  // Off until that key exists: a send that is silently dropped is worse than a recorded skip.
  // Outbound mail over SMTP. An empty SMTP_HOST is a build without mail, not a crash: the mail service
  // then captures messages instead of sending them, the same way push behaves without its key.
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  // Implicit TLS on connect (465). Otherwise the transport upgrades with STARTTLS when the server offers it.
  SMTP_SECURE: z
    .string()
    .default('false')
    .transform((v) => v.trim().toLowerCase() === 'true'),
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  // The envelope sender. A bare address is enough; a display name needs the "Name <addr>" form.
  SMTP_FROM: z.string().default('ZMarketeer <no-reply@oktomart.com>'),
  // The three app addresses are NOT here. They are the platform setting `urls`, read at the moment a
  // link is written (see platform/app-urls.ts), because a host is a product figure a screen can change
  // and a hardcoded default here would be a second answer to the same question. The environment
  // variables WEB_APP_URL, MOBILE_APP_URL and ADMIN_APP_URL still exist as an override for the case
  // where the stored value is wrong; app-urls.ts reads them from process.env directly and they have
  // no default, so nothing in code restates a host.
  // Web push: the VAPID pair identifies this server to every browser's push service. The public key
  // is also shipped to the client build (it is public by design); the private one never leaves the
  // server. No pair configured is a build without web push, the same known state as no FCM account.
  PUSH_VAPID_PUBLIC_KEY: z.string().default(''),
  PUSH_VAPID_PRIVATE_KEY: z.string().default(''),
  // A URL or mailto: the contact the push service shows if our sends ever misbehave.
  PUSH_VAPID_SUBJECT: z.string().default('mailto:no-reply@oktomart.com'),
  PUSH_IOS_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v.trim().toLowerCase() === 'true'),
});

export type AppConfig = z.infer<typeof schema>;

/**
 * Turns zod's issue list into one sentence a person can act on. A variable that is simply
 * absent is reported as missing by name; anything else keeps zod's own wording so a bad
 * value (a short secret, a port that is not a number) still says what is wrong with it.
 */
export function describeEnvIssues(error: z.ZodError, env: NodeJS.ProcessEnv): string {
  return error.issues
    .map((issue) => {
      const key = issue.path.join('.') || '(root)';
      if (env[key] === undefined) return `${key} is missing`;
      return `${key} is invalid (${issue.message})`;
    })
    .join(', ');
}

const databaseSchema = schema.pick({ DATABASE_URL: true, DATABASE_POOL_MAX: true });
export type DatabaseConfig = z.infer<typeof databaseSchema>;

/**
 * The migrate and seed scripts talk to Postgres and nothing else, so they validate only what they
 * need. Without this they handed `undefined` to pg and pg answered with a SASL error, which reads
 * like a password problem rather than a missing variable.
 */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const result = databaseSchema.safeParse(env);
  if (result.success) return result.data;
  throw new Error(
    `Invalid environment: ${describeEnvIssues(result.error, env)}. Set DATABASE_URL in the repo-root .env file, or export it before starting.`,
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = schema.safeParse(env);
  if (result.success) {
    return { ...result.data, API_PUBLIC_URL: result.data.API_PUBLIC_URL || `http://127.0.0.1:${result.data.PORT}` };
  }
  const detail = describeEnvIssues(result.error, env);
  throw new Error(
    `Invalid environment: ${detail}. Set these in the repo-root .env file, or export them before starting.`,
  );
}
