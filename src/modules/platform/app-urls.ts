import { SettingsService } from './settings.service.js';

/**
 * The address of one of the three surfaces, as the platform should use it right now.
 *
 * Two sources, one rule: an environment variable that is actually set wins, and the stored setting is
 * the value otherwise. The direction matters. A console value that points a mail at the wrong host is
 * fixed from the console, but a value that makes the console itself unreachable is fixed by setting
 * the env var and restarting, which is the only way back in. The card's help text says so.
 *
 * Read per call, not cached: a change applies to the next mail.
 */
export type AppSurface = 'web' | 'mobile' | 'admin';

const ENV_KEY: Record<AppSurface, string> = {
  web: 'WEB_APP_URL',
  mobile: 'MOBILE_APP_URL',
  admin: 'ADMIN_APP_URL',
};

const SETTING_KEY: Record<AppSurface, 'webApp' | 'mobileApp' | 'adminApp'> = {
  web: 'webApp',
  mobile: 'mobileApp',
  admin: 'adminApp',
};

/** The override as the process actually received it: an unset or blank variable is not an override. */
export function appUrlOverride(surface: AppSurface): string | null {
  const raw = process.env[ENV_KEY[surface]];
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed.replace(/\/+$/, '') : null;
}

/** The stored setting, with the override applied. */
export async function appUrl(settings: SettingsService, surface: AppSurface): Promise<string> {
  const override = appUrlOverride(surface);
  if (override) return override;
  const urls = await settings.get('urls');
  return urls[SETTING_KEY[surface]].replace(/\/+$/, '');
}
