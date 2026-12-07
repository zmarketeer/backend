import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { CATEGORIES, CONTENT_PROFILES, GENDERS, PLATFORMS, matrixSchema, taxonomySchema } from './admin.service.js';

export const tierSchema = z.object({
  name: z.string().min(1),
  minCredibilityScore: z.number().int().min(0).max(100),
  minFollowers: z.number().int().min(0),
  minEngagementRate: z.number().min(0).max(100),
});

export const settingsSchemas = {
  tiers: z.array(tierSchema).min(1).refine((rows) => new Set(rows.map((r) => r.name)).size === rows.length, 'Duplicate tier name'),
  features: z.object({ chat: z.boolean(), supportTicketSystem: z.boolean(), supportContactUrl: z.string().url().nullable() }),
  discovery: z.object({ pageSize: z.number().int().min(1).max(100), defaultSort: z.enum(['CREDIBILITY', 'FOLLOWERS', 'ENGAGEMENT']) }),
  matrix: matrixSchema,
  taxonomies: taxonomySchema,
  // The platform's fee, in basis points, and the account brands transfer to. A null rate means the
  // fee is not configured, and nothing may show a total until it is.
  // The fixed list behind the brand's sector. Codes are Latin and stable, labels are what a person
  // reads; a brand stores the code so a filter chip can never be a typo.
  industries: z
    .array(z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]*$/), labelAr: z.string().min(1) }))
    .min(1)
    .refine((rows) => new Set(rows.map((r) => r.code)).size === rows.length, 'Duplicate industry code'),
  billing: z.object({
    feeRateBp: z.number().int().min(0).max(10_000).nullable(),
    bank: z.object({ bankName: z.string(), accountName: z.string(), iban: z.string() }),
  }),
} as const;

export type SettingKey = keyof typeof settingsSchemas;

export const DEFAULT_SETTINGS = {
  tiers: [
    { name: 'A', minCredibilityScore: 80, minFollowers: 100000, minEngagementRate: 3 },
    { name: 'B', minCredibilityScore: 60, minFollowers: 25000, minEngagementRate: 2 },
    { name: 'C', minCredibilityScore: 0, minFollowers: 0, minEngagementRate: 0 },
  ],
  features: { chat: false, supportTicketSystem: false, supportContactUrl: null },
  discovery: { pageSize: 20, defaultSort: 'CREDIBILITY' },
  matrix: {
    countries: [
      { code: 'EG', platforms: [...PLATFORMS] },
      { code: 'SA', platforms: [...PLATFORMS] },
    ],
  },
  taxonomies: {
    categories: [...CATEGORIES],
    contentProfiles: [...CONTENT_PROFILES],
    platforms: [...PLATFORMS],
    genders: [...GENDERS],
  },
  // Ten percent, the rate the reference shows, so a drawer has a working value out of the box. The
  // admin owns it from there; the bank fields start empty and must be filled before a brand can pay.
  billing: { feeRateBp: 1000, bank: { bankName: '', accountName: '', iban: '' } },
  industries: [
    { code: 'FURNITURE_HOME', labelAr: 'أثاث ومنزل' },
    { code: 'FOOD_BEVERAGE', labelAr: 'أغذية ومشروبات' },
    { code: 'BEAUTY_CARE', labelAr: 'تجميل وعناية' },
  ],
} as const;

@Injectable()
export class SettingsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async get<K extends SettingKey>(key: K): Promise<z.infer<(typeof settingsSchemas)[K]>> {
    const [row] = await this.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, key));
    const schemaFor = settingsSchemas[key];
    if (!row) return schemaFor.parse(DEFAULT_SETTINGS[key]) as z.infer<(typeof settingsSchemas)[K]>;
    return schemaFor.parse(row.value) as z.infer<(typeof settingsSchemas)[K]>;
  }

  async all() {
    const keys = Object.keys(settingsSchemas) as SettingKey[];
    const entries = await Promise.all(keys.map(async (k) => [k, await this.get(k)] as const));
    return Object.fromEntries(entries);
  }

  async set(key: string, value: unknown) {
    if (!(key in settingsSchemas)) throw new BadRequestException(`Unknown setting: ${key}`);
    const schemaFor = settingsSchemas[key as SettingKey];
    const parsed = schemaFor.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: 'Invalid setting value', issues: parsed.error.issues });
    await this.db
      .insert(schema.platformSettings)
      .values({ key, value: parsed.data as never })
      .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: parsed.data as never, updatedAt: new Date() } });
    return { key, value: parsed.data };
  }
}
