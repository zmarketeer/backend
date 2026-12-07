import { describe, expect, it } from 'vitest';
import { CATEGORY_TAXONOMY, CONTENT_PROFILE_TAXONOMY, categoryCodes, contentProfileCodes, labelFor } from '../src/common/taxonomy.js';

describe('taxonomy', () => {
  for (const [name, list] of [
    ['categories', CATEGORY_TAXONOMY],
    ['content profiles', CONTENT_PROFILE_TAXONOMY],
  ] as const) {
    it(`gives every ${name} code an Arabic label`, () => {
      for (const entry of list) {
        expect(entry.labelAr.trim().length).toBeGreaterThan(0);
        expect(entry.labelAr).toMatch(/[\u0600-\u06FF]/);
      }
    });

    it(`has no duplicate ${name} code`, () => {
      expect(new Set(list.map((entry) => entry.code)).size).toBe(list.length);
    });
  }

  it('labels a stored code', () => {
    expect(labelFor(CONTENT_PROFILE_TAXONOMY, 'REVIEWS')).toBe('مراجعات');
    expect(labelFor(CATEGORY_TAXONOMY, 'PARENTING')).toBe('أمومة وأبوة');
  });

  it('fails loudly when a code has no label instead of showing the code', () => {
    expect(() => labelFor(CONTENT_PROFILE_TAXONOMY, 'REEL')).toThrow(/without an Arabic label/);
  });

  it('keeps the codes the seed and the apps already use', () => {
    expect(categoryCodes).toContain('BEAUTY');
    expect(contentProfileCodes).toEqual(['LIFESTYLE', 'REVIEWS', 'TUTORIALS', 'VLOG', 'COMEDY', 'PHOTOGRAPHY', 'UNBOXING', 'RECIPES']);
  });
});
