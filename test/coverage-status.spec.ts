import { describe, expect, it } from 'vitest';
import { coverageStatusFor } from '../src/common/coverage-status.js';

describe('coverageStatusFor', () => {
  it('never leaves a coverage undecided under a completed campaign', () => {
    for (let step = 0; step < 100; step += 1) {
      const status = coverageStatusFor('COMPLETED', step / 100);
      expect(['APPROVED', 'REJECTED']).toContain(status);
    }
  });

  it('never asks for a revision under a completed campaign', () => {
    for (let step = 0; step < 100; step += 1) {
      expect(coverageStatusFor('COMPLETED', step / 100)).not.toBe('REVISION_REQUESTED');
    }
  });

  it('still seeds undecided coverages under campaigns that are open', () => {
    const seen = new Set(Array.from({ length: 100 }, (_, step) => coverageStatusFor('ACTIVE', step / 100)));
    expect(seen.has('PENDING')).toBe(true);
    expect(seen.has('REVISION_REQUESTED')).toBe(true);
  });

  it('keeps a roll of exactly 1 inside the table instead of returning undefined', () => {
    expect(coverageStatusFor('COMPLETED', 1)).toBe('REJECTED');
  });
});
