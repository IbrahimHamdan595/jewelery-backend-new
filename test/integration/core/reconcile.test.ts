import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { supplierDrifts, unitDrifts } from '../../../src/core/reconcile.js';
import type { Db } from '../../../src/db/client.js';
import { coinTypes } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { addUnitType } from '../../helpers/catalog.js';
import { createTestDatabase } from '../../helpers/db.js';
import { countQueries } from '../../helpers/gl.js';
import { addAdjustment, addBuyback, addOrder, addOrderLine, addPurchase, addSupplier, addSupplierBalance, addSupplierPayment } from '../../helpers/stock.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;

beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'a@example.com', password: 'correct-horse-1' });
});
afterAll(() => t.close());
beforeEach(async () => {
  await db.execute(sql`TRUNCATE order_items, orders, supplier_purchase_items, supplier_purchases, supplier_payments, supplier_balances, walkin_buybacks, manual_adjustments, suppliers, coin_types, ounce_types CASCADE`);
});

type Kind = 'COIN' | 'OUNCE';
const unit = (kind: Kind, qty: number, over: Partial<typeof coinTypes.$inferInsert> = {}) => addUnitType(db, kind, { onHandQty: qty, ...over });
const ref = (kind: Kind, id: string) => (kind === 'COIN' ? { coinTypeId: id } : { ounceTypeId: id });
const buy = (kind: Kind, id: string, quantity: number) => addPurchase(db, {}, [{ itemKind: kind, quantity, ...ref(kind, id) }]);
const sell = async (kind: Kind, id: string, quantity: number, status: 'COMPLETED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'VOIDED', refundedQty = 0) => {
  const o = await addOrder(db, { status });
  await addOrderLine(db, o.id, { itemKind: kind, quantity, refundedQty, ...ref(kind, id) });
};
const setStored = (kind: Kind, id: string, qty: number) =>
  db.execute(sql`UPDATE ${sql.identifier(kind === 'COIN' ? 'coin_types' : 'ounce_types')} SET on_hand_qty = ${qty} WHERE id = ${id}`);
const adjust = (kind: Kind, id: string, delta: string) => addAdjustment(db, { targetType: kind === 'COIN' ? 'COIN_STOCK' : 'OUNCE_STOCK', targetId: id, delta });

describe.each(['COIN', 'OUNCE'] as const)('unitDrifts (%s)', (kind) => {
  it('expected qty sums every source: purchase 10, buyback 4, adjustments -2 and +5, a COMPLETED sale of 1 → computed 16', async () => {
    const u = await unit(kind, 0);
    await buy(kind, u.id, 10);
    await addBuyback(db, { kind, quantity: 4, ...ref(kind, u.id) });
    await adjust(kind, u.id, '-2.000');
    await adjust(kind, u.id, '5.000');
    await sell(kind, u.id, 1, 'COMPLETED');
    expect(await unitDrifts(db)).toEqual([{ kind, id: u.id, code: u.code, name_en: u.nameEn, stored: 0, computed: 16, drift: -16 }]);
    await setStored(kind, u.id, 16);
    expect(await unitDrifts(db)).toEqual([]);
  });

  it('reports drift when stored disagrees: stored 10, computed 8, drift 2', async () => {
    const u = await unit(kind, 10);
    await buy(kind, u.id, 8);
    expect(await unitDrifts(db)).toEqual([{ kind, id: u.id, code: u.code, name_en: u.nameEn, stored: 10, computed: 8, drift: 2 }]);
  });

  it('purchase 10, PARTIALLY_REFUNDED sale of 3 with 1 refunded, stored 8 → no drift', async () => {
    const u = await unit(kind, 8);
    await buy(kind, u.id, 10);
    await sell(kind, u.id, 3, 'PARTIALLY_REFUNDED', 1);
    expect(await unitDrifts(db)).toEqual([]);
  });

  it('REFUNDED sale of 2 with 2 refunded, stored = purchases → no drift', async () => {
    const u = await unit(kind, 10);
    await buy(kind, u.id, 10);
    await sell(kind, u.id, 2, 'REFUNDED', 2);
    expect(await unitDrifts(db)).toEqual([]);
  });

  it('VOIDED sale → no drift', async () => {
    const u = await unit(kind, 10);
    await buy(kind, u.id, 10);
    await sell(kind, u.id, 3, 'VOIDED');
    expect(await unitDrifts(db)).toEqual([]);
  });

  it('a hand-edited quantity shows with the right sign', async () => {
    const u = await unit(kind, 11);
    await buy(kind, u.id, 8);
    expect((await unitDrifts(db)).map((d) => d.drift)).toEqual([3]);
    await setStored(kind, u.id, 5);
    expect((await unitDrifts(db)).map((d) => d.drift)).toEqual([-3]);
  });
});

describe('unitDrifts: grouping', () => {
  it('clean when stored matches (and with no types at all)', async () => {
    expect(await unitDrifts(db)).toEqual([]);
    const c = await unit('COIN', 8);
    await buy('COIN', c.id, 8);
    expect(await unitDrifts(db)).toEqual([]);
  });

  it('isolates per unit type, and a coin and a bar with one id do not share history', async () => {
    const id = newId();
    const a = await unit('COIN', 5, { id });
    const b = await unit('COIN', 100);
    await unit('OUNCE', 0, { id }); // a bar with the coin's id, stored 0: clean unless history leaks across kinds
    await buy('COIN', a.id, 5);
    expect(await unitDrifts(db)).toEqual([{ kind: 'COIN', id: b.id, code: b.code, name_en: b.nameEn, stored: 100, computed: 0, drift: 100 }]);
  });

  it('a history sum above 2^31 is reported, not an integer-out-of-range error', async () => {
    const c = await unit('COIN', 0);
    await buy('COIN', c.id, 2_000_000_000);
    await buy('COIN', c.id, 2_000_000_000);
    expect(await unitDrifts(db)).toMatchObject([{ stored: 0, computed: 4_000_000_000, drift: -4_000_000_000 }]);
  });

  it('orders by kind, then code', async () => {
    const codes = ['k', 'c', 'h', 'a', 'f', 'm', 'b', 'j', 'e', 'd'];
    for (const code of codes) await unit('COIN', 1, { code });
    await unit('OUNCE', 1, { code: 'A' });
    expect((await unitDrifts(db)).map((d) => `${d.kind}-${d.code}`)).toEqual([...codes.sort().map((c) => `COIN-${c}`), 'OUNCE-A']);
  });

  it.each([2, 40])('unitDrifts is one statement for %i unit types', async (n) => {
    for (let i = 0; i < n; i++) await unit(i % 2 ? 'COIN' : 'OUNCE', i);
    const { result, queries } = await countQueries(() => unitDrifts(db));
    expect(queries).toBe(1);
    expect(result.length).toBeGreaterThan(0);
  });
});

describe('supplierDrifts', () => {
  it('cash 1000.00 due, 400.00 paid at creation, a 100.000 payment, balance 500.000 → no drift', async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalCashDue: '1000.00', cashPaidAtCreation: '400.00' });
    await addSupplierPayment(db, { supplierId: s.id, unit: 'CASH', amount: '100.000' });
    await addSupplierBalance(db, { supplierId: s.id, unit: 'CASH', karat: '', balance: '500.000' });
    expect(await supplierDrifts(db)).toEqual([]);
    await db.execute(sql`UPDATE supplier_balances SET balance = 499.000`);
    expect(await supplierDrifts(db)).toEqual([
      { supplier_id: s.id, unit: 'CASH', karat: null, stored: '499.000', computed: '500.000', drift: '-1.000', supplier_name: s.name },
    ]);
  });

  it("gold 30.000 K21 due, 10.000 paid, balance 25.000 → {unit: 'GOLD', karat: 'K21', stored: '25.000', computed: '20.000', drift: '5.000'}", async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalGramsDueByKarat: { K21: '30.000' }, gramsPaidAtCreationByKarat: { K21: '10.000' } });
    await addSupplierBalance(db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '25.000' });
    expect(await supplierDrifts(db)).toEqual([
      { supplier_id: s.id, unit: 'GOLD', karat: 'K21', stored: '25.000', computed: '20.000', drift: '5.000', supplier_name: s.name },
    ]);
  });

  it('a GOLD payment lowers its karat line; a CASH payment ignores a karat; two karats stay apart', async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalCashDue: '50.00', totalGramsDueByKarat: { K21: '30.000', K18: '7.000' } });
    await addSupplierPayment(db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', amount: '4.000' });
    await addSupplierPayment(db, { supplierId: s.id, unit: 'CASH', karat: 'K21', amount: '2.000' });
    await addSupplierBalance(db, { supplierId: s.id, unit: 'CASH', karat: '', balance: '48.000' });
    await addSupplierBalance(db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '26.000' });
    await addSupplierBalance(db, { supplierId: s.id, unit: 'GOLD', karat: 'K18', balance: '7.000' });
    expect(await supplierDrifts(db)).toEqual([]);
  });

  it('two purchases of one supplier add up', async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalCashDue: '10.00' });
    await addPurchase(db, { supplierId: s.id, totalCashDue: '5.50' });
    expect((await supplierDrifts(db)).map((d) => [d.stored, d.computed, d.drift])).toEqual([['0.000', '15.500', '-15.500']]);
  });

  it("a balance with no history → computed '0.000', supplier_name set", async () => {
    const s = await addSupplier(db);
    await addSupplierBalance(db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '12.500' });
    expect(await supplierDrifts(db)).toEqual([
      { supplier_id: s.id, unit: 'GOLD', karat: 'K21', stored: '12.500', computed: '0.000', drift: '12.500', supplier_name: s.name },
    ]);
  });

  it('a purchase with no balance row is a drift of -due (the FULL JOIN keeps both sides)', async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalCashDue: '10.00' });
    expect(await supplierDrifts(db)).toEqual([
      { supplier_id: s.id, unit: 'CASH', karat: null, stored: '0.000', computed: '10.000', drift: '-10.000', supplier_name: s.name },
    ]);
  });

  it('a stored JSON null or array in the gold dues is read as no gold, not a 500 (R13)', async () => {
    const s = await addSupplier(db);
    const a = await addPurchase(db, { supplierId: s.id });
    const b = await addPurchase(db, { supplierId: s.id });
    await db.execute(sql`UPDATE supplier_purchases SET total_grams_due_by_karat = 'null'::json WHERE id = ${a.id}`);
    await db.execute(sql`UPDATE supplier_purchases SET total_grams_due_by_karat = '[1]'::json WHERE id = ${b.id}`);
    expect(await supplierDrifts(db)).toEqual([]);
  });

  it('drifts sorted by supplier_id, unit, karat', async () => {
    const a = await addSupplier(db, { id: 's-a' });
    const b = await addSupplier(db, { id: 's-b' });
    for (const [s, unitName, karat] of [[b, 'CASH', ''], [a, 'GOLD', 'K22'], [a, 'GOLD', 'K18'], [a, 'CASH', '']] as const) {
      await addSupplierBalance(db, { supplierId: s.id, unit: unitName, karat, balance: '1.000' });
    }
    expect((await supplierDrifts(db)).map((d) => [d.supplier_id, d.unit, d.karat])).toEqual([
      ['s-a', 'CASH', null], ['s-a', 'GOLD', 'K18'], ['s-a', 'GOLD', 'K22'], ['s-b', 'CASH', null],
    ]);
  });

  it('supplierDrifts is one statement', async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalCashDue: '10.00', totalGramsDueByKarat: { K21: '1.000' } });
    const { result, queries } = await countQueries(() => supplierDrifts(db));
    expect(queries).toBe(1);
    expect(result).toHaveLength(2);
  });

  it('a legacy gram figure with 4 places prints in full instead of failing; normal rows stay at 3', async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalGramsDueByKarat: { K21: '12.3456' }, totalCashDue: '1.00' });
    expect(await supplierDrifts(db)).toEqual([
      { supplier_id: s.id, unit: 'CASH', karat: null, stored: '0.000', computed: '1.000', drift: '-1.000', supplier_name: s.name },
      { supplier_id: s.id, unit: 'GOLD', karat: 'K21', stored: '0.000', computed: '12.3456', drift: '-12.3456', supplier_name: s.name },
    ]);
  });

  it('a GOLD payment with no karat lands on key \'\' and drifts by -amount; a GOLD balance on \'\' is refused', async () => {
    const s = await addSupplier(db);
    await addSupplierPayment(db, { supplierId: s.id, unit: 'GOLD', karat: null, amount: '2.000' });
    expect(await supplierDrifts(db)).toEqual([
      { supplier_id: s.id, unit: 'GOLD', karat: null, stored: '0.000', computed: '-2.000', drift: '2.000', supplier_name: s.name },
    ]);
    // a GOLD balance on key '' is refused: every Node writer parses the karat (carry f)
    await expect(addSupplierBalance(db, { supplierId: s.id, unit: 'GOLD', karat: '', balance: '-2.000' })).rejects.toMatchObject({
      cause: { code: '23514', constraint: 'supplier_balances_karat_check' },
    });
    await expect(addSupplierBalance(db, { supplierId: s.id, unit: 'CASH', karat: 'K21', balance: '1.000' })).rejects.toMatchObject({
      cause: { code: '23514', constraint: 'supplier_balances_karat_check' },
    });
  });

  it('a gram figure keeps its three places', async () => {
    const s = await addSupplier(db);
    await addPurchase(db, { supplierId: s.id, totalGramsDueByKarat: { K24: '0.001' } });
    expect((await supplierDrifts(db))[0]).toMatchObject({ computed: '0.001', drift: '-0.001' });
  });
});
