/**
 * One taxonomy for the whole platform: categories and content profiles live here as wire codes
 * with the Arabic label a person reads. Codes stay the stored value everywhere (influencers,
 * campaigns, settings); apps label them at the edge and never store the label.
 */
export type TaxonomyEntry = { code: string; labelAr: string };

export const CATEGORY_TAXONOMY: TaxonomyEntry[] = [
  { code: 'FASHION', labelAr: 'أزياء' },
  { code: 'BEAUTY', labelAr: 'جمال' },
  { code: 'FOOD', labelAr: 'طعام' },
  { code: 'TRAVEL', labelAr: 'سفر' },
  { code: 'TECH', labelAr: 'تقنية' },
  { code: 'FITNESS', labelAr: 'لياقة' },
  { code: 'PARENTING', labelAr: 'أمومة وأبوة' },
  { code: 'AUTOMOTIVE', labelAr: 'سيارات' },
  { code: 'HOME', labelAr: 'منزل' },
  { code: 'ENTERTAINMENT', labelAr: 'ترفيه' },
];

export const CONTENT_PROFILE_TAXONOMY: TaxonomyEntry[] = [
  { code: 'LIFESTYLE', labelAr: 'أسلوب حياة' },
  { code: 'REVIEWS', labelAr: 'مراجعات' },
  { code: 'TUTORIALS', labelAr: 'شروحات' },
  { code: 'VLOG', labelAr: 'فلوق' },
  { code: 'COMEDY', labelAr: 'كوميديا' },
  { code: 'PHOTOGRAPHY', labelAr: 'تصوير' },
  { code: 'UNBOXING', labelAr: 'فتح منتجات' },
  { code: 'RECIPES', labelAr: 'وصفات' },
];

export const TAXONOMIES = { categories: CATEGORY_TAXONOMY, contentProfiles: CONTENT_PROFILE_TAXONOMY };

export const categoryCodes = CATEGORY_TAXONOMY.map((entry) => entry.code);
export const contentProfileCodes = CONTENT_PROFILE_TAXONOMY.map((entry) => entry.code);

/**
 * Label for a stored code. A code with no label throws instead of leaking onto a screen as
 * "REEL" in the middle of Arabic, which is what a silent fallback did.
 */
export function labelFor(taxonomy: TaxonomyEntry[], code: string): string {
  const entry = taxonomy.find((row) => row.code === code);
  if (!entry) throw new Error(`taxonomy code without an Arabic label: ${code}`);
  return entry.labelAr;
}
