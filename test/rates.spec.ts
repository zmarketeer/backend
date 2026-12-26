import { describe, it, expect } from 'vitest';
import { figuresAreReproducible, resolveRates, singleCountry, vatAmountFor, vatBase } from '../src/modules/campaigns/rates.js';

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

describe('the money rule', () => {
  it("matches Ahmed's worked example: 10,000 cost, 10% fee, 14% VAT is 12,540", () => {
    const rates = resolveRates({ countryCode: 'EG', feeRateBp: 1000, taxRateBp: 1400, vatEnabled: true }, 1000);
    const serviceFee = Math.round((10_000 * (rates.feeRateBp as number)) / 10_000);
    const vat = vatAmountFor(vatBase({ influencerCost: 10_000, serviceFee }), rates.vatRateBp);
    expect(serviceFee).toBe(1000);
    expect(vat).toBe(1540);
    expect(10_000 + serviceFee + (vat as number)).toBe(12_540);
  });

  it('charges VAT on the fee too, not on the cost alone', () => {
    expect(vatBase({ influencerCost: 10_000, serviceFee: 1000 })).toBe(11_000);
    expect(vatBase({ influencerCost: 10_000, serviceFee: null })).toBe(10_000);
  });
});

describe('whether a stored split could have come out of the pricing path', () => {
  it('accepts a row the rule reproduces and a row that never carried the split', () => {
    expect(figuresAreReproducible({ influencerCost: 2_500, serviceFee: 250, vatAmount: 385, feeRateBp: 1000, vatRateBp: 1400 })).toMatchObject({ ok: true, fields: [] });
    // A gift payment is priced by the country's fixed fee, so it has no rate to reproduce.
    expect(figuresAreReproducible({ influencerCost: 0, serviceFee: 500, vatAmount: 70, feeRateBp: null, vatRateBp: 1400 }).ok).toBe(true);
    // A row from before these columns existed carries nothing to contradict.
    expect(figuresAreReproducible({ influencerCost: null, serviceFee: null, vatAmount: null, feeRateBp: 1000, vatRateBp: 1400 }).ok).toBe(true);
  });

  it('rejects the production shape and states each gap', () => {
    const check = figuresAreReproducible({ influencerCost: 2_850, serviceFee: 250, vatAmount: 35, feeRateBp: 1000, vatRateBp: 1400 });
    expect(check.ok).toBe(false);
    // The fee the rule gives on 2,850 is 285, not 250; the VAT is 14% of (2,850 + 285) = 439, not 35.
    expect(check.fields).toEqual(['serviceFee', 'vatAmount']);
    expect(check.feeShortfall).toBe(35);
    expect(check.vatShortfall).toBe(404);
  });
});
