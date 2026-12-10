import { describe, expect, it } from 'vitest';
import { invoiceAmounts } from '../../../src/core/ar.js';

const one = (unitPrice: string, vat: string, rate = '1', quantity = 1) => invoiceAmounts([{ quantity, unitPrice }], vat, rate);

describe('invoiceAmounts', () => {
  it('2 × 100.00 at 11% → subtotal 200.00, vat 22.00, total 222.00, base equal', () => {
    expect(one('100.00', '11', '1', 2)).toEqual({
      lineTotals: ['200.00'], subtotal: '200.00', vat: '22.00', total: '222.00', baseSubtotal: '200.00', baseVat: '22.00', baseTotal: '222.00',
    });
  });

  it('VAT rounds half-even: 0.05 × 10% → 0.00 vat on 0.05, 0.15 × 10% → 0.02', () => {
    expect(one('0.05', '10')).toMatchObject({ vat: '0.00', total: '0.05' });
    expect(one('0.15', '10')).toMatchObject({ vat: '0.02', total: '0.17' });
  });

  it('LBP 1,790,000 at 89,500 → base 20.00', () => {
    expect(one('1790000.00', '0', '89500')).toMatchObject({ total: '1790000.00', baseSubtotal: '20.00', baseVat: '0.00', baseTotal: '20.00' });
  });

  it('base_vat and base_subtotal round separately, base_total is their sum', () => {
    // 0.03 at 50% → vat 0.02; at rate 2: base_subtotal 0.015 → 0.02, base_vat 0.01, sum 0.03 (rounding the 0.05 total once would give 0.02)
    expect(one('0.03', '50', '2')).toMatchObject({ subtotal: '0.03', vat: '0.02', total: '0.05', baseSubtotal: '0.02', baseVat: '0.01', baseTotal: '0.03' });
  });
});
