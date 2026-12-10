import { describe, expect, it } from 'vitest';
import { Dec } from '../../../src/core/money.js';
import { AGING_BUCKETS, agingBucket, bucketsOut, daysBetween, emptyBuckets, runningStatement } from '../../../src/core/subledger.js';

describe('agingBucket', () => {
  it("0, 30 → 0_30; 31, 60 → 31_60; 61, 90 → 61_90; 91 → 90_plus; −7 → 0_30 (Python's)", () => {
    expect([0, 30, 31, 60, 61, 90, 91, -7].map(agingBucket)).toEqual(['0_30', '0_30', '31_60', '31_60', '61_90', '61_90', '90_plus', '0_30']);
  });
});

describe('daysBetween', () => {
  it.each([
    ['2026-05-31', '2026-06-30', 30],
    ['2026-06-30', '2026-05-31', -30],
    ['2026-06-01', '2026-05-31', -1],
    ['0001-01-01', '0001-01-02', 1],
  ])('(%s, %s) → %i', (a, b, n) => {
    expect(daysBetween(a, b)).toBe(n);
  });
});

describe('runningStatement', () => {
  it("from '300.00': +200, −50 → balances '500.00', '450.00', closing '450.00'", () => {
    const r = runningStatement('300.00', [
      { debit: '200.00', credit: '0.00' },
      { debit: '0.00', credit: '50' },
    ]);
    expect(r.events).toEqual([
      { debit: '200.00', credit: '0.00', balance: '500.00' },
      { debit: '0.00', credit: '50.00', balance: '450.00' },
    ]);
    expect(r.closing).toBe('450.00');
  });
  it('no events → closing = opening', () => {
    expect(runningStatement('300.00', [])).toEqual({ events: [], closing: '300.00' });
  });
});

describe('bucketsOut', () => {
  it('keeps AGING_BUCKETS order at 2 places half-even', () => {
    const b = emptyBuckets();
    b['90_plus'] = new Dec('1.005');
    b['31_60'] = new Dec('2.5');
    const out = bucketsOut(b);
    expect(Object.keys(out)).toEqual([...AGING_BUCKETS]);
    expect(out).toEqual({ '0_30': '0.00', '31_60': '2.50', '61_90': '0.00', '90_plus': '1.00' });
  });
  it("0.005 → '0.00', 0.015 → '0.02' (half-even)", () => {
    const b = emptyBuckets();
    b['0_30'] = new Dec('0.005');
    b['31_60'] = new Dec('0.015');
    expect(bucketsOut(b)).toMatchObject({ '0_30': '0.00', '31_60': '0.02' });
  });
});
