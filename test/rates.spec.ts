import { describe, it, expect } from 'vitest';
import { resolveRates, singleCountry } from '../src/modules/campaigns/rates.js';

const eg = { countryCode: 'EG', feeRateBp: null, taxRateBp: 1400, vatEnabled: true };
const sa = { countryCode: 'SA', feeRateBp: 500, taxRateBp: 1500, vatEnabled: true };

describe('country rates', () => {
  it('takes the country fee when the country has one', () => {
    const r = resolveRates(sa, 1000);
    expect(r.feeRateBp).toBe(500);
    expect(r.feeRateSource).toBe('country');
  });

  it('falls back to the global fee when the country has none, never to zero', () => {
    const r = resolveRates(eg, 1000);
    expect(r.feeRateBp).toBe(1000);
    expect(r.feeRateSource).toBe('global');
  });

  it('reports unset when neither the country nor the platform has a rate', () => {
    const r = resolveRates(eg, null);
    expect(r.feeRateBp).toBeNull();
    expect(r.feeRateSource).toBe('unset');
  });

  it('charges VAT only where it is switched on', () => {
    expect(resolveRates(sa, 1000).vatRateBp).toBe(1500);
    expect(resolveRates({ ...sa, vatEnabled: false }, 1000).vatRateBp).toBeNull();
  });

  it('has no VAT rate when VAT is on but no rate is set, rather than inventing one', () => {
    expect(resolveRates({ ...sa, taxRateBp: null }, 1000).vatRateBp).toBeNull();
  });

  it('resolves the country a campaign names through its branches', () => {
    expect(singleCountry(['EG', 'EG', 'EG'])).toBe('EG');
    expect(singleCountry([])).toBeNull();
  });

  it('refuses a campaign that names two countries instead of picking one', () => {
    expect(() => singleCountry(['EG', 'SA'])).toThrow(/more than one country/);
  });
});
