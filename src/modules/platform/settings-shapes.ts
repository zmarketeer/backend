import { z } from 'zod';
import { categoryCodes, contentProfileCodes } from '../../common/taxonomy.js';

/**
 * The shapes the platform's settings and its discovery order are built from.
 *
 * They live here rather than in `admin.service.ts` because `settings.service.ts` needs them and
 * `admin.service.ts` needs `settings.service.ts`: with both in one file the import cycle left
 * `SettingsService` undefined at boot in the compiled build. A module that imports nothing from either
 * breaks the cycle for good.
 */

/**
 * How discovery can be ordered, in one place because two schemas and one service have to agree.
 *
 * `RECOMMENDED` is the default order and not a score: verified people first, then licensed, then reach.
 * The other four are what a brand asks for by name.
 */
export const DISCOVERY_SORTS = ['RECOMMENDED', 'FOLLOWERS', 'ENGAGEMENT', 'COMPLETED_CAMPAIGNS', 'NEWEST'] as const;

export const PLATFORMS = ['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK'] as const;
/** Codes come from the one taxonomy module, so a code cannot exist without an Arabic label. */
export const CATEGORIES = categoryCodes as unknown as readonly [string, ...string[]];
export const CONTENT_PROFILES = contentProfileCodes as unknown as readonly [string, ...string[]];
export const GENDERS = ['FEMALE', 'MALE', 'OTHER'] as const;
export const LICENSE_STATUSES = ['NONE', 'PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED'] as const;

export const matrixSchema = z.object({
  countries: z
    .array(z.object({ code: z.string().length(2), platforms: z.array(z.enum(PLATFORMS)) }))
    .min(1)
    .refine((rows) => new Set(rows.map((r) => r.code.toUpperCase())).size === rows.length, 'Duplicate country'),
});

export const taxonomySchema = z.object({
  categories: z.array(z.string().min(1)).min(1),
  contentProfiles: z.array(z.string().min(1)).min(1),
  platforms: z.array(z.enum(PLATFORMS)).min(1),
  genders: z.array(z.enum(GENDERS)).min(1),
});

