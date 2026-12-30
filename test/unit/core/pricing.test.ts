import { describe, expect, it } from 'vitest';
import { karatMarkup, priceProduct, priceUnit, type PricedProduct, type PricedUnit } from '../../../src/core/pricing.js';

const none = { markupK18: '0', markupK21: '0', markupK24: '0' };
const prod = (o: Partial<PricedProduct>): PricedProduct => ({
  karat: 'K21',
  weightGrams: '10.000',
  marginPercent: '20.00',
  makingCharge: '15.00',
  stoneValueUsd: null,
  ...o,
});
// K21 (0.875): a 24K rate of 80 is 70 a gram
const unit = (o: Partial<PricedUnit>): PricedUnit => ({
  karat: 'K21',
  weightGrams: '10.000',
  markupPerGram: '0',
  marginMode: 'USD',
  marginValue: '0',
  ...o,
});

describe('priceProduct (ports of test_pricing_stone.py)', () => {
  it('stone value adds after margin and making', () => {
    const base = priceProduct(prod({}), '60', none);
    expect(base.finalPrice).toBe('645.00');
    const withStone = priceProduct(prod({ stoneValueUsd: '300.00' }), '60', none);
    expect(withStone.finalPrice).toBe('945.00');
    expect(withStone.marginAmount).toBe(base.marginAmount);
    expect(withStone.stoneValue).toBe('300.00');
  });

  it('no stone is identical to today, rounding once at the end', () => {
    const p = priceProduct(
      prod({ karat: 'K18', weightGrams: '4.800', marginPercent: '18.00', makingCharge: '25.00' }),
      '57.33',
      { ...none, markupK18: '1.5' },
    );
    expect(p.finalPrice).toBe('277.03');
    expect(p.stoneValue).toBe('0.00');
  });

  it("the audit's P1 ring", () => {
    const ring = prod({ karat: 'K24', weightGrams: '5.000', marginPercent: '10.00', makingCharge: '5.55' });
    expect(priceProduct({ ...ring, stoneValueUsd: '300.00' }, '100', none).finalPrice).toBe('855.00');
    expect(priceProduct({ ...ring, stoneValueUsd: null }, '100', none).finalPrice).toBe('555.00');
  });

  it('rounds half up (half-even would give 0.00)', () => {
    const q = priceProduct(prod({ weightGrams: '1.000', marginPercent: '0', makingCharge: '0.005' }), '0', none);
    expect(q.finalPrice).toBe('0.01');
  });
});

describe('half-up ties', () => {
  it('K18 purity rate 84.30 × 0.75 = 63.225 → 63.23', () => {
    expect(priceProduct(prod({ karat: 'K18', weightGrams: '1' }), '84.30', none).purityRate).toBe('63.23');
  });
  it('K24 (0.999) at 100, 15 percent: 14.985 → 14.99 and 114.885 → 114.89', () => {
    const r = priceProduct(prod({ karat: 'K24', weightGrams: '1', marginPercent: '15', makingCharge: '0' }), '100', none);
    expect([r.marginAmount, r.finalPrice]).toEqual(['14.99', '114.89']);
  });
});

describe('karatMarkup', () => {
  it("K18/K21/K24 from settings, K22 is '0'", () => {
    const m = { markupK18: '1.10', markupK21: '2.20', markupK24: '3.30' };
    expect(karatMarkup(m, 'K18')).toBe('1.10');
    expect(karatMarkup(m, 'K21')).toBe('2.20');
    expect(karatMarkup(m, 'K24')).toBe('3.30');
    expect(karatMarkup(m, 'K22')).toBe('0');
  });

  it('K22 takes no markup in a price even when the others are non-zero', () => {
    const m = { markupK18: '1.10', markupK21: '2.20', markupK24: '3.30' };
    const p = priceProduct(prod({ karat: 'K22', marginPercent: '0', makingCharge: '0' }), '100', m);
    expect(p.effectiveRate).toBe('91.70');
    expect(p.finalPrice).toBe('917.00');
  });
});

describe('priceUnit (ports of test_unit_pricing.py, at the type\'s karat)', () => {
  it('the rate follows the karat, as a product\'s does', () => {
    const at = (karat: PricedUnit['karat']) => priceUnit(unit({ karat, weightGrams: '8.000' }), '100').finalPrice;
    expect([at('K18'), at('K21'), at('K22'), at('K24')]).toEqual(['600.00', '700.00', '733.60', '799.20']);
  });
  it('flat margin, positive markup', () => {
    expect(priceUnit(unit({ markupPerGram: '5', marginValue: '20' }), '80')).toEqual({
      effectiveRate: '75.00',
      metalValue: '750.00',
      marginAmount: '20.00',
      finalPrice: '770.00',
    });
  });
  it('flat margin, negative markup', () => {
    expect(priceUnit(unit({ weightGrams: '8.000', markupPerGram: '-3', marginValue: '10' }), '80').finalPrice).toBe('546.00');
  });
  it('percent margin', () => {
    expect(priceUnit(unit({ weightGrams: '5', marginMode: 'PERCENT', marginValue: '12' }), '80').finalPrice).toBe('392.00');
  });
  it('rounds to 2 places', () => {
    expect(priceUnit(unit({ weightGrams: '3.333' }), '81.41').finalPrice).toBe('237.42');
  });
  it('ties round half up at the third decimal', () => {
    // 65 × 0.001 = 0.065: half-even would give 0.06
    expect(priceUnit(unit({ weightGrams: '0.001', markupPerGram: '-5' }), '80')).toMatchObject({ metalValue: '0.07', finalPrice: '0.07' });
  });
  it('an invalid mode throws', () => {
    expect(() => priceUnit(unit({ marginMode: 'BOGUS' as 'USD' }), '100')).toThrow("margin_mode must be 'USD' or 'PERCENT', got 'BOGUS'");
  });
  it('the seeded K22 lira and K24 bar (Python: 822.00 and 3172.51, both at 24K)', () => {
    expect(priceUnit(unit({ karat: 'K22', weightGrams: '8.000', markupPerGram: '1.5', marginValue: '10' }), '100')).toEqual({
      effectiveRate: '93.20',
      metalValue: '745.60',
      marginAmount: '10.00',
      finalPrice: '755.60',
    });
    expect(
      priceUnit(unit({ karat: 'K24', weightGrams: '31.103', marginMode: 'PERCENT', marginValue: '2' }), '100'),
    ).toMatchObject({ effectiveRate: '99.90', metalValue: '3107.19', marginAmount: '62.14', finalPrice: '3169.33' });
  });
});
