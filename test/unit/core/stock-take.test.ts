import { describe, expect, it } from 'vitest';
import { toAdjustmentTarget } from '../../../src/core/stock-take.js';
import { adjustmenttargetEnum, stocktakereftypeEnum } from '../../../src/db/schema.js';

// port of test_stock_take_ref_type_mapping
describe('toAdjustmentTarget', () => {
  it('each ref type maps to the same-named adjustment target', () => {
    expect(toAdjustmentTarget('COIN_STOCK')).toBe('COIN_STOCK');
    expect(toAdjustmentTarget('OUNCE_STOCK')).toBe('OUNCE_STOCK');
    expect(toAdjustmentTarget('PRODUCT')).toBe('PRODUCT');
  });

  it('every stocktakereftypeEnum value has a mapping to a real adjustment target', () => {
    for (const ref of stocktakereftypeEnum.enumValues) {
      expect(adjustmenttargetEnum.enumValues, ref).toContain(toAdjustmentTarget(ref));
    }
    expect(stocktakereftypeEnum.enumValues).toEqual(['COIN_STOCK', 'OUNCE_STOCK', 'PRODUCT']);
  });

  it('the mapping is one-to-one', () => {
    const targets = stocktakereftypeEnum.enumValues.map(toAdjustmentTarget);
    expect(new Set(targets).size).toBe(stocktakereftypeEnum.enumValues.length);
  });
});
