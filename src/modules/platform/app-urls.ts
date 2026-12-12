import { SettingsService } from './settings.service.js';

/**
 * The address of one of the three surfaces, as the platform should use it right now.
 *
 * One source: the `urls` platform setting, which the console edits. Nothing else in the code carries a
 * copy of a host - not config.ts, not a mail template - because two answers to the same question drift
 * and a wrong host in a mail fails silently until somebody clicks it.
 *
 * The environment variable is an override, not a second source: it exists so that a stored value which
 * is wrong can be bypassed without waiting for a console that may itself be unreachable, and it has no
 * default. Unset or blank means the setting answers.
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
