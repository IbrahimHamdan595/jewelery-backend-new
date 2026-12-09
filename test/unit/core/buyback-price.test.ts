import { describe, expect, it } from 'vitest';
import { assertRateDrift, buybackPrice, resolveMargin } from '../../../src/core/buyback-price.js';
import { HttpError } from '../../../src/core/http-errors.js';
import type { Karat } from '../../../src/core/karat.js';
import type { SettingsRow } from '../../../src/core/settings.js';

const price = (rate24k: string, karat: Karat, weightGrams: string, marginMode: string, marginValue: string) =>
  buybackPrice({ rate24k, karat, weightGrams, marginMode, marginValue });
const failure = (fn: () => unknown): [number, unknown] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpError) return [e.status, e.detail];
    throw e;
  }
  throw new Error('did not throw');
};

// port of test_buyback_pricing.py; the ties were also run through Python's compute_buyback_price
describe('buybackPrice', () => {
  it('usd per gram margin k21', () => {
    expect(price('80', 'K21', '10', 'USD_PER_GRAM', '2')).toEqual({ purityRate: '70.00', effectiveRatePerGram: '68.00', buyPrice: '680.00' });
  });
  it('percent margin k24', () => {
    expect(price('100', 'K24', '5', 'PERCENT', '5')).toEqual({ purityRate: '99.90', effectiveRatePerGram: '94.91', buyPrice: '474.53' });
  });
  it('k22 supported', () => {
    const r = price('100', 'K22', '8', 'USD_PER_GRAM', '0');
    expect([r.purityRate, r.buyPrice]).toEqual(['91.70', '733.60']);
  });
  it('zero margin pays full metal value', () => {
    expect(price('70', 'K18', '4', 'USD_PER_GRAM', '0').buyPrice).toBe('210.00');
  });
  it('margin cannot push buy price negative', () => {
    expect(failure(() => price('70', 'K18', '4', 'USD_PER_GRAM', '100'))).toEqual([
      422,
      'Buyback margin produces a non-positive rate (purity_rate=52.50, effective=-47.50). Refusing to compute.',
    ]);
  });
  it('an effective rate of exactly zero is refused', () => {
    expect(failure(() => price('70', 'K18', '4', 'USD_PER_GRAM', '52.5'))[0]).toBe(422);
  });
  it('invalid margin mode', () => {
    expect(failure(() => price('80', 'K21', '1', 'BOGUS', '2'))).toEqual([422, "margin_mode must be 'USD_PER_GRAM' or 'PERCENT', got 'BOGUS'"]);
  });
  it('percent margin above 100 rejected', () => {
    expect(failure(() => price('80', 'K21', '1', 'PERCENT', '105.0000'))).toEqual([422, 'PERCENT margin must be < 100, got 105.0000']);
    expect(failure(() => price('80', 'K21', '1', 'PERCENT', '100.0000'))).toEqual([422, 'PERCENT margin must be < 100, got 100.0000']);
  });
  it('the checks run in order: mode, then PERCENT >= 100, then effective > 0', () => {
    // BOGUS with a 105 value is a mode error; PERCENT 105 on a rate that would also be non-positive is the 100 error
    expect(failure(() => price('80', 'K21', '1', 'BOGUS', '105'))[1]).toMatch(/^margin_mode/);
    expect(failure(() => price('0', 'K21', '1', 'PERCENT', '105'))[1]).toMatch(/^PERCENT margin/);
  });
  it('returned keys', () => {
    expect(Object.keys(price('80', 'K21', '1', 'USD_PER_GRAM', '2'))).toEqual(['purityRate', 'effectiveRatePerGram', 'buyPrice']);
  });
  it('buy price is rounded from the unrounded effective rate', () => {
    // 94.905 × 5 = 474.525 → 474.53; the rounded 94.91 × 5 would give 474.55
    expect(price('100', 'K24', '5', 'PERCENT', '5').buyPrice).toBe('474.53');
  });
  it('real ties round half up (Python: 77.95, 96.29, 874.95)', () => {
    // 85 × 0.917 = 77.945 and 105 × 0.917 = 96.285: half-even would give 77.94 and 96.28
    expect(price('85', 'K22', '1', 'USD_PER_GRAM', '0')).toEqual({ purityRate: '77.95', effectiveRatePerGram: '77.95', buyPrice: '77.95' });
    expect(price('105', 'K22', '1', 'USD_PER_GRAM', '0').purityRate).toBe('96.29');
    // 87.495 per gram is a tie too (87.50 either way); the buy price 874.95 stays unrounded-from-effective
    expect(price('100', 'K21', '10', 'USD_PER_GRAM', '0.005')).toEqual({ purityRate: '87.50', effectiveRatePerGram: '87.50', buyPrice: '874.95' });
  });
});

describe('resolveMargin', () => {
  const settings = { defaultBuybackMarginMode: 'PERCENT', defaultBuybackMarginValue: '3.0000' } as SettingsRow;
  const body = { manual_price: null, margin_mode: null, margin_value: null };
  it("a manual price wins; 'BOGUS' → Invalid margin_mode 'BOGUS'; null mode → the settings' mode", () => {
    expect(resolveMargin({ ...body, manual_price: '10.00', margin_mode: 'BOGUS' }, settings)).toEqual({ priceMode: 'MANUAL', marginMode: null, marginValue: null });
    expect(failure(() => resolveMargin({ ...body, margin_mode: 'BOGUS' }, settings))).toEqual([422, "Invalid margin_mode 'BOGUS'"]);
    expect(resolveMargin(body, settings)).toEqual({ priceMode: 'FORMULA', marginMode: 'PERCENT', marginValue: '3.0000' });
    expect(resolveMargin({ ...body, margin_mode: 'USD_PER_GRAM', margin_value: '1.5000' }, settings)).toEqual({
      priceMode: 'FORMULA', marginMode: 'USD_PER_GRAM', marginValue: '1.5000',
    });
  });
});

describe('assertRateDrift', () => {
  it("current 100.00, quoted 97.00, max 2.00 → 409 'Gold rate drifted 3.09% since quote (quoted 97.00, current 100.00, max 2.00%). Re-quote and confirm with seller.'", () => {
    expect(failure(() => assertRateDrift('100.00', '97.00', '2.00'))).toEqual([
      409,
      'Gold rate drifted 3.09% since quote (quoted 97.00, current 100.00, max 2.00%). Re-quote and confirm with seller.',
    ]);
  });
  it('98.50 against 100.00 → passes (1.50%)', () => {
    expect(() => assertRateDrift('98.50', '100.00', '2.00')).not.toThrow();
  });
  it('exactly 2.00% → passes; just over → 409', () => {
    expect(() => assertRateDrift('102.00', '100.00', '2.00')).not.toThrow();
    expect(failure(() => assertRateDrift('102.01', '100.00', '2.00'))[0]).toBe(409);
  });
  it('2.125 prints 2.12 (half-even, as Python)', () => {
    expect(failure(() => assertRateDrift('81.70', '80.00', '2.00'))[1]).toMatch(/^Gold rate drifted 2\.12% since quote \(quoted 80\.00, current 81\.70,/);
  });
  it('a quote of zero or less is not checked (Python)', () => {
    expect(() => assertRateDrift('100.00', '0.00', '2.00')).not.toThrow();
  });
});
