import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { holdingRows, zakatHoldings, type ZakatHoldings } from '../../../src/core/zakat.js';
import type { Db } from '../../../src/db/client.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { addLot, addProduct, addUnitType } from '../../helpers/catalog.js';
import { createTestDatabase } from '../../helpers/db.js';
import { countQueries } from '../../helpers/gl.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;

beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'a@example.com', password: 'correct-horse-1' });
});
afterAll(() => t.close());
beforeEach(async () => {
  await db.execute(sql`TRUNCATE products, coin_types, ounce_types, gold_lots CASCADE`);
});

const holdings = async (): Promise<ZakatHoldings> => zakatHoldings(await holdingRows(db));
const bucket = (h: ZakatHoldings, karat: string) => h.by_karat.find((b) => b.karat === karat)!;
const ZERO = { products: '0.000', coins: '0.000', ounces: '0.000', lots: '0.000', used: '0.000' };

describe('holdingRows', () => {
  it('filters exclude sold, melted, depleted and zero-quantity rows (port of test_zakat_filters); RESERVED and an inactive coin type count', async () => {
    const k21 = { karat: 'K21' as const, weightGrams: '10.000' };
    await addProduct(db, { ...k21, status: 'AVAILABLE' });
    await addProduct(db, { ...k21, status: 'RESERVED' });
    // 999 g on every excluded row: one leak and the total is far off
    for (const status of ['SOLD', 'MELTED', 'INACTIVE'] as const) await addProduct(db, { ...k21, weightGrams: '999.000', status, isActive: status === 'SOLD' });
    // a zero quantity adds 0 either way; the negative one is what fails if a quantity filter is dropped
    for (const qty of [0, -1]) await addProduct(db, { ...k21, weightGrams: '999.000', status: 'AVAILABLE', onHandQty: qty });

    await addUnitType(db, 'COIN', { karat: 'K22', weightGrams: '5.000', onHandQty: 4, isActive: false });
    for (const qty of [0, -1]) await addUnitType(db, 'COIN', { karat: 'K22', weightGrams: '999.000', onHandQty: qty });

    await addUnitType(db, 'OUNCE', { karat: 'K24', weightGrams: '31.104', onHandQty: 2 });
    for (const qty of [0, -1]) await addUnitType(db, 'OUNCE', { karat: 'K24', weightGrams: '999.000', onHandQty: qty });

    await addLot(db, { karat: 'K18', weightGrams: '50.000', weightRemainingGrams: '50.000' });
    await addLot(db, { karat: 'K18', weightGrams: '99.000', weightRemainingGrams: '99.000', isDepleted: true });
    // not depleted with nothing left: counted, as 0 (200 here would mean the original weight was read)
    await addLot(db, { karat: 'K24', weightGrams: '200.000', weightRemainingGrams: '0.000' });

    expect(await holdings()).toEqual({
      by_karat: [
        { karat: 'K18', grams_by_source: { ...ZERO, lots: '50.000' }, total_weight_grams: '50.000', au_grams: '37.500' },
        { karat: 'K21', grams_by_source: { ...ZERO, products: '20.000' }, total_weight_grams: '20.000', au_grams: '17.500' },
        { karat: 'K22', grams_by_source: { ...ZERO, coins: '20.000' }, total_weight_grams: '20.000', au_grams: '18.340' },
        { karat: 'K24', grams_by_source: { ...ZERO, ounces: '62.208' }, total_weight_grams: '62.208', au_grams: '62.146' },
      ],
      total_au_grams: '135.486',
    });
  });

  // R5: the multiplication and grouping live in the SQL, so these run against it
  it("coin quantity multiplies weight: 8.000 g × 3 → coins '24.000'", async () => {
    await addUnitType(db, 'COIN', { karat: 'K22', weightGrams: '8.000', onHandQty: 3 });
    expect(bucket(await holdings(), 'K22')).toEqual({ karat: 'K22', grams_by_source: { ...ZERO, coins: '24.000' }, total_weight_grams: '24.000', au_grams: '22.008' });
  });

  it("ounce quantity multiplies weight: 31.104 g × 3 → ounces '93.312'", async () => {
    await addUnitType(db, 'OUNCE', { karat: 'K24', weightGrams: '31.104', onHandQty: 3 });
    // 93.312 × 0.999 = 93.218688
    expect(bucket(await holdings(), 'K24')).toEqual({ karat: 'K24', grams_by_source: { ...ZERO, ounces: '93.312' }, total_weight_grams: '93.312', au_grams: '93.219' });
  });

  it("lots use the remaining grams: weight 100.000, remaining 80.000 → lots '80.000'", async () => {
    await addLot(db, { karat: 'K21', weightGrams: '100.000', weightRemainingGrams: '80.000' });
    expect(bucket(await holdings(), 'K21').grams_by_source).toEqual({ ...ZERO, lots: '80.000' });
  });

  it("rows of one karat and source accumulate: K18 1.000 g × 2 plus 2.000 g × 1 → products '4.000'", async () => {
    await addProduct(db, { karat: 'K18', weightGrams: '1.000', onHandQty: 2 });
    await addProduct(db, { karat: 'K18', weightGrams: '2.000', onHandQty: 1 });
    expect(await holdingRows(db)).toEqual([{ source: 'products', karat: 'K18', grams: '4.000' }]);
    expect(bucket(await holdings(), 'K18')).toEqual({ karat: 'K18', grams_by_source: { ...ZERO, products: '4.000' }, total_weight_grams: '4.000', au_grams: '3.000' });
  });

  it('every karat and source is grouped apart: one row each, in no particular order', async () => {
    await addProduct(db, { karat: 'K21', weightGrams: '1.000' });
    await addUnitType(db, 'COIN', { karat: 'K21', weightGrams: '2.000', onHandQty: 1 });
    await addUnitType(db, 'OUNCE', { karat: 'K21', weightGrams: '3.000', onHandQty: 1 });
    await addLot(db, { karat: 'K21', weightGrams: '4.000', weightRemainingGrams: '4.000' });
    await addLot(db, { karat: 'K22', weightGrams: '5.000', weightRemainingGrams: '5.000' });
    const rows = await holdingRows(db);
    expect(rows).toHaveLength(5);
    expect(rows).toEqual(
      expect.arrayContaining([
        { source: 'products', karat: 'K21', grams: '1.000' },
        { source: 'coins', karat: 'K21', grams: '2.000' },
        { source: 'ounces', karat: 'K21', grams: '3.000' },
        { source: 'lots', karat: 'K21', grams: '4.000' },
        { source: 'lots', karat: 'K22', grams: '5.000' },
      ]),
    );
  });

  describe('product weight × quantity (port of test_product_quantity, its two zakat cases)', () => {
    it("a K24 product of 10.000 g: quantity 3 → '30.000', quantity 1 → '10.000', the column default (1) → '10.000'", async () => {
      const p = await addProduct(db, { karat: 'K24', weightGrams: '10.000', onHandQty: 3 });
      expect(bucket(await holdings(), 'K24').total_weight_grams).toBe('30.000');
      await db.execute(sql`UPDATE products SET on_hand_qty = 1 WHERE id = ${p.id}`);
      expect(bucket(await holdings(), 'K24').total_weight_grams).toBe('10.000');
      await db.execute(sql`TRUNCATE products CASCADE`);
      await addProduct(db, { karat: 'K24', weightGrams: '10.000', onHandQty: undefined });
      expect(bucket(await holdings(), 'K24').total_weight_grams).toBe('10.000');
    });

    it("the query uses the quantity: 4 × 1.000 g K24 on hand → products '4.000'", async () => {
      await addProduct(db, { karat: 'K24', weightGrams: '1.000', onHandQty: 4 });
      expect(bucket(await holdings(), 'K24').grams_by_source.products).toBe('4.000');
    });
  });

  it('holdingRows is one statement', async () => {
    await addProduct(db, { karat: 'K18' });
    await addLot(db, { karat: 'K18' });
    const { result, queries } = await countQueries(() => holdingRows(db));
    expect(result).toHaveLength(2);
    expect(queries).toBe(1);
  });
});
