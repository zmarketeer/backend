import { Injectable } from '@nestjs/common';
import { loadConfig } from '../../config.js';

/**
 * Which integrations this deployment has credentials for, read from the environment it runs in.
 *
 * Nothing about an integration's keys lives in the database and nothing about them reaches a browser:
 * the console asks whether a platform is configured and gets a boolean, never a value and never a masked
 * one, because a masked key still travels out of the deploy it was kept in. Credentials arrive as
 * environment variables and stay there.
 *
 * `configured` is true only when every key that integration needs is present and non-empty. It is not a
 * health check: a key that is set but wrong still reads as configured, because the only honest thing this
 * endpoint can know is whether the deployment was given the credentials at all.
 */
export type IntegrationPlatform = 'STORAGE' | 'REALTIME' | 'PUSH' | 'MAIL' | 'YOUTUBE';

const present = (...values: (string | undefined)[]) => values.every((value) => Boolean(value && value.trim()));

@Injectable()
export class IntegrationsService {
  /**
   * The five integrations this API itself reads keys for. A platform whose keys are read by another
   * service (the collector, for one) is not in this list: this API cannot see that environment, and
   * answering for it would be a guess.
   */
  list(): { platform: IntegrationPlatform; configured: boolean; webPushConfigured?: boolean }[] {
    const cfg = loadConfig();
    // YouTube's keys are read straight off the environment by its adapter, so they are read the same way
    // here rather than being given a second home in the config schema.
    const youtubeId = process.env.GOOGLE_CLIENT_ID;
    const youtubeSecret = process.env.GOOGLE_CLIENT_SECRET;
    // The VAPID pair is read the same way and for the same reason: the web push sender reads it straight
    // off the environment, and a second home for it in the config schema would be a second answer to
    // whether the deployment has one.
    const vapidPublic = process.env.PUSH_VAPID_PUBLIC_KEY;
    const vapidPrivate = process.env.PUSH_VAPID_PRIVATE_KEY;

    // Push accepts the service account whole or as the three values it is made of, which is the shape a
    // secret form collects. Either form is a configured deployment; a partial one is not.
    const pushWhole = present(cfg.PUSH_FCM_SERVICE_ACCOUNT_JSON);
    const pushParts = present(cfg.PUSH_FCM_PROJECT_ID, cfg.PUSH_FCM_CLIENT_EMAIL, cfg.PUSH_FCM_PRIVATE_KEY);

    return [
      // Object storage, Cloudflare R2 over the S3 API. The local-directory driver is a development
      // fallback, not a configured store, so it does not make this true.
      { platform: 'STORAGE', configured: present(cfg.S3_ENDPOINT, cfg.S3_BUCKET, cfg.S3_ACCESS_KEY, cfg.S3_SECRET_KEY) },
      // The socket layer. A client cannot open a connection without the token secret, so all three
      // values are required before this reads as configured.
      { platform: 'REALTIME', configured: present(cfg.CENTRIFUGO_API_URL, cfg.CENTRIFUGO_API_KEY, cfg.CENTRIFUGO_TOKEN_SECRET) },
      // Push has two transports now, and one boolean cannot answer for both: a deployment with a VAPID
      // pair and no FCM sends to browsers and to no phone, and one with FCM and no pair is the reverse.
      // `configured` keeps its old meaning - the phone path - so nothing that already reads it changes,
      // and the browser path answers separately. The alternative, an OR of the two, would report push
      // configured on a deployment where one of the two is silently dead.
      {
        platform: 'PUSH',
        configured: pushWhole || pushParts,
        webPushConfigured: present(vapidPublic, vapidPrivate),
      },
      // Mail. The host alone is not enough to authenticate, so the user and password are part of the
      // answer; a deployment without them is a build that captures mail instead of sending it.
      { platform: 'MAIL', configured: present(cfg.SMTP_HOST, cfg.SMTP_USER, cfg.SMTP_PASSWORD) },
      { platform: 'YOUTUBE', configured: present(youtubeId, youtubeSecret) },
    ];
  }
}
