import { describe, expect, it } from 'vitest';
import { assertSnapshotFits } from '../../../src/core/zakat.js';

const OK = { totalAuGrams: '1.000', totalAuValueUsd: '1.00', zakatAuGrams: '1.000', zakatValueUsd: '1.00' };
const G = ['99999999999.999', '100000000000.000'] as const; // numeric(14,3): max, max + 0.001
const U = ['999999999999.99', '1000000000000.00'] as const; // numeric(14,2)
const CASES = [
  ['totalAuGrams', 'total_au_grams', ...G],
  ['totalAuValueUsd', 'total_au_value_usd', ...U],
  ['zakatAuGrams', 'zakat_au_grams', ...G],
  ['zakatValueUsd', 'zakat_value_usd', ...U],
] as const;

describe('assertSnapshotFits', () => {
  it.each(CASES)('%s: the column max passes, max + one unit is refused with the exact text', (key, field, max, over) => {
    expect(() => assertSnapshotFits({ ...OK, [key]: max })).not.toThrow();
    expect(() => assertSnapshotFits({ ...OK, [key]: over })).toThrow(`Zakat snapshot is too large: ${field} ${over} is above ${max}.`);
  });

  it('two overflowing fields: the first in column order is named', () => {
    expect(() => assertSnapshotFits({ ...OK, totalAuValueUsd: U[1], zakatAuGrams: G[1] })).toThrow(/total_au_value_usd/);
  });
});
