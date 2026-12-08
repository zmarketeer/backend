import { describe, expect, it } from 'vitest';

import { readableCode } from '../src/common/crypto.js';

describe('readableCode', () => {
  it('never produces the characters a person confuses when reading a code aloud', () => {
    const codes = Array.from({ length: 200 }, () => readableCode(6)).join('');
    expect(codes).not.toMatch(/[ILOU]/);
  });

  it('has the requested length and uses the rest of the alphabet', () => {
    const codes = Array.from({ length: 50 }, () => readableCode(6));
    expect(codes.every((code) => code.length === 6)).toBe(true);
    expect(new Set(codes.join('')).size).toBeGreaterThan(20);
  });
});
