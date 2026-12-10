import { describe, expect, it } from 'vitest';
import { Dec } from '../../../src/core/money.js';
import { lineCost, recomputeTotals } from '../../../src/core/orders.js';

const line = { karat: 'K22', weightGrams: '8.000', goldRateAtSale: '100.00' } as const;

// the expected strings were computed with Python's Decimal in the reference venv (_cogs_cost_for_item's arithmetic and quantize)
describe('lineCost', () => {
  it('a product with a cost: cost × quantity', () => {
    expect(lineCost({ ...line, itemKind: 'PRODUCT', quantity: 2 }, '120.00')).toBe('240.00');
  });

  it('no cost: rate × grams × purity × quantity', () => {
    expect(lineCost({ ...line, itemKind: 'PRODUCT', quantity: 3 }, null)).toBe('2200.80');
  });

  it('a coin or bar line uses the formula even when a cost is passed', () => {
    expect(lineCost({ ...line, itemKind: 'COIN', quantity: 3 }, '1.00')).toBe('2200.80');
  });

  it('a tie rounds to even: 0.045 → 0.04 (half-up would say 0.05), 0.075 → 0.08', () => {
    expect(lineCost({ itemKind: 'COIN', karat: 'K18', weightGrams: '0.001', goldRateAtSale: '60.00', quantity: 1 }, null)).toBe('0.04');
    expect(lineCost({ itemKind: 'COIN', karat: 'K18', weightGrams: '0.001', goldRateAtSale: '100.00', quantity: 1 }, null)).toBe('0.08');
  });
});

describe('recomputeTotals', () => {
  const sale = { vatPercent: '11.00', discountPercent: '0.00', lbpExchangeRate: '89500.00' };

  it('test_1_3: refunding the 500.00 product leaves 500.00 / 55.00 / 555.00; then 2 of 5 coins leaves 300.00 / 33.00 / 333.00', () => {
    const product = recomputeTotals(sale, [{ finalPrice: '500.00', refundedAmount: '500.00' }, { finalPrice: '500.00', refundedAmount: '0.00' }]);
    expect(product).toEqual({ subtotal: '500.00', vatAmount: '55.00', discountAmount: '0.00', totalUsd: '555.00', totalLbp: '49672500.00' });
    const coins = recomputeTotals(sale, [{ finalPrice: '500.00', refundedAmount: '500.00' }, { finalPrice: '500.00', refundedAmount: '200.00' }]);
    expect(coins).toMatchObject({ subtotal: '300.00', vatAmount: '33.00', totalUsd: '333.00' });
  });

  it('test_2_5: the discount scales with what is left: 1000 at 10% off, half refunded → 50.00 off, total 505.00', () => {
    const t = recomputeTotals({ ...sale, discountPercent: '10.00' }, [{ finalPrice: '1000.00', refundedAmount: '500.00' }]);
    expect(t).toMatchObject({ subtotal: '500.00', vatAmount: '55.00', discountAmount: '50.00', totalUsd: '505.00' });
  });

  it('three lines of 333.33: each drop, and the drops add up to the sale total', () => {
    const lines = (n: number) => [0, 1, 2].map((i) => ({ finalPrice: '333.33', refundedAmount: i < n ? '333.33' : '0.00' }));
    const totals = [0, 1, 2, 3].map((n) => recomputeTotals(sale, lines(n)).totalUsd);
    expect(totals).toEqual(['1109.99', '739.99', '370.00', '0.00']);
    const drops = totals.slice(1).map((t, i) => new Dec(totals[i]!).minus(t));
    expect(drops.map((d) => d.toFixed(2))).toEqual(['370.00', '369.99', '370.00']);
    expect(drops.reduce((a, b) => a.plus(b)).toFixed(2)).toBe(totals[0]);
  });
});
