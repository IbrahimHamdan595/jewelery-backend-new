import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ITEM_CODE_SEQUENCE, itemCodePrefix, nextItemCode } from '../../../src/core/item-code.js';
import type { Db } from '../../../src/db/client.js';
import { sql } from 'drizzle-orm';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
});
afterAll(() => t.close());

describe('item codes', () => {
  it('prefixes and sequence names', () => {
    expect(itemCodePrefix('PRODUCT', 'K18')).toBe('FN-18K-');
    expect(itemCodePrefix('COIN', 'K22')).toBe('FN-COIN-22K-');
    expect(itemCodePrefix('OUNCE', 'K24')).toBe('FN-OZ-24K-');
    expect(ITEM_CODE_SEQUENCE.PRODUCT.K18).toBe('item_code_product_k18');
    expect(ITEM_CODE_SEQUENCE.OUNCE.K21).toBe('item_code_ounce_k21');
  });

  it('first codes per kind and karat', async () => {
    expect(await nextItemCode(db, 'PRODUCT', 'K18')).toBe('FN-18K-0001');
    expect(await nextItemCode(db, 'PRODUCT', 'K18')).toBe('FN-18K-0002');
    expect(await nextItemCode(db, 'PRODUCT', 'K21')).toBe('FN-21K-0001');
    expect(await nextItemCode(db, 'COIN', 'K22')).toBe('FN-COIN-22K-0001');
    expect(await nextItemCode(db, 'OUNCE', 'K24')).toBe('FN-OZ-24K-0001');
  });

  it('20 concurrent calls give 20 distinct codes 0001–0020', async () => {
    const codes = await Promise.all(Array.from({ length: 20 }, () => nextItemCode(db, 'PRODUCT', 'K24')));
    const want = Array.from({ length: 20 }, (_, i) => `FN-24K-${String(i + 1).padStart(4, '0')}`);
    expect([...codes].sort()).toEqual(want);
  });

  it('9999 is followed by 10000', async () => {
    await db.execute(sql`SELECT setval('item_code_product_k18', 9999)`);
    expect(await nextItemCode(db, 'PRODUCT', 'K18')).toBe('FN-18K-10000');
    expect(await nextItemCode(db, 'PRODUCT', 'K18')).toBe('FN-18K-10001');
  });

  it('a rolled-back transaction leaves a gap, never a duplicate', async () => {
    const rollback = new Error('rollback');
    let inside = '';
    await expect(
      db.transaction(async (tx) => {
        inside = await nextItemCode(tx, 'COIN', 'K24');
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(inside).toBe('FN-COIN-24K-0001');
    expect(await nextItemCode(db, 'COIN', 'K24')).toBe('FN-COIN-24K-0002');
  });
});
