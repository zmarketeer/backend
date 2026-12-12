import { SettingsService } from './settings.service.js';

/**
 * The address of one of the three surfaces, as the platform should use it right now.
 *
 * The order is: what the console saved, then the environment variable, then the setting's own default.
 *
 * The stored value wins because a field an environment variable silently beats is not controllable from
 * the console, and this host is a product figure a screen owns. The variable is only a seed for a
 * deployment that has never saved the card - it is not a veto over a person's choice. The default is
 * last so that a brand-new database can still write a mail before anyone opens the settings screen.
 *
 * Nothing else in the code carries a copy of a host - not config.ts, not a mail template - because two
 * answers to the same question drift, and a wrong host in a mail fails silently until somebody clicks it.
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

/** The seed as the process actually received it: an unset or blank variable is not a seed. */
export function appUrlOverride(surface: AppSurface): string | null {
  const raw = process.env[ENV_KEY[surface]];
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed.replace(/\/+$/, '') : null;
}

/** What the console saved, else the environment's seed, else the setting's default. */
export async function appUrl(settings: SettingsService, surface: AppSurface): Promise<string> {
  const stored = await settings.stored('urls');
  if (stored) return stored[SETTING_KEY[surface]].replace(/\/+$/, '');
  const seed = appUrlOverride(surface);
  if (seed) return seed;
  const urls = await settings.get('urls');
  return urls[SETTING_KEY[surface]].replace(/\/+$/, '');
}
