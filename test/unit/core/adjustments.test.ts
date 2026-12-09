import { describe, expect, it } from 'vitest';
import { productStatusAfter, wholeDelta } from '../../../src/core/adjustments.js';
import { HttpError } from '../../../src/core/http-errors.js';

describe('wholeDelta', () => {
  it("'2.000' → 2, '-3.000' → -3, '1.500' → 422 with the label in the text", () => {
    expect(wholeDelta('2.000', 'X')).toBe(2);
    expect(wholeDelta('-3.000', 'X')).toBe(-3);
    expect(wholeDelta('999999999.000', 'X')).toBe(999999999);
    let err: unknown;
    try {
      wholeDelta('1.500', 'COIN_STOCK / OUNCE_STOCK');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 422, detail: 'delta must be an integer for COIN_STOCK / OUNCE_STOCK adjustments' });
  });

  it('a label other than the unit one is printed as given', () => {
    expect(() => wholeDelta('0.001', 'PRODUCT')).toThrow('delta must be an integer for PRODUCT adjustments');
  });
});

describe('productStatusAfter', () => {
  it('0 → SOLD, 1 → AVAILABLE', () => {
    expect(productStatusAfter(0)).toBe('SOLD');
    expect(productStatusAfter(1)).toBe('AVAILABLE');
    expect(productStatusAfter(2_147_483_647)).toBe('AVAILABLE');
  });
});
