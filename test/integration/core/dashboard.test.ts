import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { apAging } from '../../../src/core/ap.js';
import { adoptSeededAccounts } from '../../../src/core/bank.js';
import { buildDashboard, dashboardWindows } from '../../../src/core/dashboard.js';
import { systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { NO_RATE_DETAIL } from '../../../src/core/gold-rate.js';
import { newId } from '../../../src/core/ids.js';
import { appendInventoryEvent, INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { readSnapshot } from '../../../src/db/client.js';
import { bankAccounts, goldLots, goldRateOverrides, orderItems, orders, products, settings } from '../../../src/db/schema.js';
import { adminCookie, ledgerRows, seedRate, testConfig, type Harness } from '../../helpers/app.js';
import { addArInvoice } from '../../helpers/ar.js';
import { addLot, addProduct, addUnitType, firstUserId } from '../../helpers/catalog.js';
import { accountingHarness, adminId, countQueries, openPeriodRow, postManual } from '../../helpers/gl.js';
import { addOrder, addOrderLine, addPurchase, addSupplier, addSupplierBalance, type OrderRow } from '../../helpers/stock.js';

const GOLD = testConfig().gold;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-15T09:00:00Z'); // noon in Beirut, Monday 2026-06-15
const ago = (ms: number, from = NOW): string => new Date(from - ms).toISOString();

let h: Harness;
// a database per test: the stock tiles sum every lot and product, so no test may see another's rows
beforeEach(async () => {
  h = await accountingHarness();
}, 30_000);
afterEach(() => h.close());

const dash = (nowMs = NOW) => readSnapshot(h.db, (tx) => buildDashboard(tx, nowMs, GOLD));
const rate = (rate24k = '80.00', fetchedAt = ago(MINUTE)) => seedRate(h.db, { rate24k, fetchedAt });
/** An order (COMPLETED, an hour before NOW unless overridden) and its lines, numbered from 1. */
async function sale(order: Partial<typeof orders.$inferInsert>, lines: Partial<typeof orderItems.$inferInsert>[] = []) {
  const o = await addOrder(h.db, { createdAt: ago(HOUR), ...order });
  for (const [i, l] of lines.entries()) await addOrderLine(h.db, o.id, { lineNo: i + 1, ...l });
  return o;
}

describe('windows and sales (ports of test_dashboard)', () => {
  it('windows: seven Beirut days ending today; 2026-06-15T20:59:59Z is the 15th, 21:00:00Z the 16th; in January the day turns at 22:00:00Z', async () => {
    expect(dashboardWindows(Date.parse('2026-06-15T20:59:59Z'))).toEqual({
      today: '2026-06-15',
      todayStart: '2026-06-14T21:00:00.000Z',
      todayEnd: '2026-06-15T21:00:00.000Z',
      weekStart: '2026-06-08T21:00:00.000Z',
      weekEnd: '2026-06-15T21:00:00.000Z',
      prevWeekStart: '2026-06-01T21:00:00.000Z',
      prevWeekEnd: '2026-06-08T21:00:00.000Z',
    });
    expect(dashboardWindows(Date.parse('2026-06-15T21:00:00Z')).today).toBe('2026-06-16');
    expect(dashboardWindows(Date.parse('2026-01-15T21:59:59Z')).today).toBe('2026-01-15');
    expect(dashboardWindows(Date.parse('2026-01-15T22:00:00Z'))).toMatchObject({ today: '2026-01-16', todayStart: '2026-01-15T22:00:00.000Z' });
    // Python's week_window(2026-06-05): from day_range(2026-05-30)[0] to day_range(2026-06-05)[1]
    expect(dashboardWindows(Date.parse('2026-06-05T09:00:00Z'))).toMatchObject({ weekStart: '2026-05-29T21:00:00.000Z', weekEnd: '2026-06-05T21:00:00.000Z' });

    // the SQL's days agree with the windows: one sale either side of each turn
    await rate('80.00', '2026-01-01T00:00:00Z');
    await sale({ createdAt: '2026-06-15T20:59:59Z', totalUsd: '1.00' });
    await sale({ createdAt: '2026-06-15T21:00:00Z', totalUsd: '2.00' });
    await sale({ createdAt: '2026-06-09T20:59:59Z', totalUsd: '4.00' }); // the last second of the previous week
    const june = await dash(Date.parse('2026-06-15T21:00:00Z'));
    expect(june.chart_data.map((c) => c.date)).toEqual(['2026-06-10', '2026-06-11', '2026-06-12', '2026-06-13', '2026-06-14', '2026-06-15', '2026-06-16']);
    expect(june.chart_data.slice(-2)).toEqual([
      { date: '2026-06-15', revenue: '1.00', is_today: false },
      { date: '2026-06-16', revenue: '2.00', is_today: true },
    ]);
    expect([june.today_orders, june.today_revenue, june.week_revenue, june.prev_week_revenue]).toEqual([1, '2.00', '3.00', '4.00']);
    await sale({ createdAt: '2026-01-15T21:59:59Z', totalUsd: '8.00' });
    await sale({ createdAt: '2026-01-15T22:00:00Z', totalUsd: '16.00' });
    const jan = await dash(Date.parse('2026-01-15T22:00:00Z'));
    expect(jan.chart_data.slice(-2)).toEqual([
      { date: '2026-01-15', revenue: '8.00', is_today: false },
      { date: '2026-01-16', revenue: '16.00', is_today: true },
    ]);
  });

  it('weight by karat K21 10.000, K18 3.000; making 50.00; avg invoice 300.00, and 0.00 with no orders', async () => {
    await rate();
    await sale({ totalUsd: '300.00' }, [
      { karat: 'K21', quantity: 2, weightGrams: '5.000', makingCharge: '25.00', finalPrice: '250.00' },
      { karat: 'K18', quantity: 1, weightGrams: '3.000', makingCharge: '0.00', finalPrice: '50.00' },
    ]);
    await sale({ createdAt: ago(3 * DAY), totalUsd: '20.00' }, [{ karat: 'K24', weightGrams: '2.000', makingCharge: '5.00', finalPrice: '20.00' }]);
    const d = await dash();
    expect(d.gold_weight_sold_today_by_karat).toEqual([{ karat: 'K18', grams: 3 }, { karat: 'K21', grams: 10 }]);
    expect(d.gold_weight_sold_week_by_karat).toEqual([{ karat: 'K18', grams: 3 }, { karat: 'K21', grams: 10 }, { karat: 'K24', grams: 2 }]);
    expect([d.making_charges_today, d.making_charges_week, d.avg_invoice_value_today, d.today_orders, d.week_revenue]).toEqual(['50.00', '55.00', '300.00', 1, '320.00']);
    const later = await dash(NOW + 7 * DAY);
    expect([later.today_orders, later.avg_invoice_value_today, later.making_charges_week, later.gold_weight_sold_week_by_karat, later.prev_week_revenue]).toEqual([
      0, '0.00', '0.00', [], '320.00',
    ]);
  });
});

describe('stock (ports of test_dashboard)', () => {
  it('valuation: pure gold 799.20, products 500.00', async () => {
    await rate('80.00');
    await addLot(h.db, { karat: 'K24', weightGrams: '10.000', weightRemainingGrams: '10.000', costBasisUsd: '700.00' });
    await addLot(h.db, { karat: 'K24', weightRemainingGrams: '5.000', isDepleted: true }); // depleted: not stock
    await addProduct(h.db, { karat: 'K21', weightGrams: '4.000', onHandQty: 2, costBasisUsd: '250.00' });
    await addProduct(h.db, { karat: 'K21', weightGrams: '4.000', status: 'MELTED', costBasisUsd: '999.00' }); // melted: not stock
    await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '8.000', onHandQty: 3 }); // 3 × 8 × 0.917 × 80 = 1760.64
    await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '8.000', onHandQty: 9, isActive: false });
    await addUnitType(h.db, 'OUNCE', { karat: 'K24', weightGrams: '31.100', onHandQty: 1 }); // 31.1 × 0.999 × 80 = 2485.512
    const d = await dash();
    expect(d.inventory_value).toEqual({
      total_usd: '5545.35', pure_gold_usd: '799.20', coins_usd: '1760.64', ounces_usd: '2485.51', products_usd: '500.00', rate_24k: '80.00', method: 'market',
    });
    expect(d.inventory).toEqual({
      pure_gold_by_karat: [{ karat: 'K24', grams_remaining: 10, lot_count: 1 }],
      coins: { on_hand_total: 3, distinct_types: 1 },
      ounces: { on_hand_total: 1, distinct_types: 1 },
      low_stock_alerts: 0,
    });
  });

  it('a rate stored as 84.31 values the stock at 126.46', async () => {
    await rate('84.31');
    await addProduct(h.db, { karat: 'K18', weightGrams: '2.000', onHandQty: 1 }); // no cost basis: valued at market
    await addLot(h.db, { karat: 'K18', weightGrams: '2.000', weightRemainingGrams: '2.000' });
    expect((await dash()).inventory_value).toEqual({
      total_usd: '252.93', pure_gold_usd: '126.46', coins_usd: '0.00', ounces_usd: '0.00', products_usd: '126.46', rate_24k: '84.31', method: 'market',
    });
  });

  it('aging, dead stock and low stock: a 365-day product is not dead, a 366-day one is', async () => {
    await rate();
    await addLot(h.db, { acquiredAt: ago(400 * DAY) });
    await addLot(h.db, { acquiredAt: ago(10 * DAY) });
    await addLot(h.db, { acquiredAt: ago(500 * DAY), isDepleted: true });
    await addProduct(h.db, { createdAt: ago(400 * DAY), onHandQty: 1, minStockQty: 5 }); // d365_plus, dead, low
    await addProduct(h.db, { createdAt: ago(365 * DAY) }); // d180_365, not dead
    await addProduct(h.db, { createdAt: ago(366 * DAY) }); // d365_plus, dead
    await addProduct(h.db, { createdAt: ago(181 * DAY) }); // d180_365
    await addProduct(h.db, { createdAt: ago(91 * DAY) }); // d90_180
    await addProduct(h.db, { createdAt: ago(400 * DAY), onHandQty: 0 }); // none on hand: no bucket, not dead
    await addProduct(h.db, { createdAt: ago(400 * DAY), status: 'MELTED', minStockQty: 5 }); // melted: nowhere
    await addUnitType(h.db, 'COIN', { onHandQty: 2, minStockQty: 2 }); // low (at the minimum)
    await addUnitType(h.db, 'OUNCE', { onHandQty: 3, minStockQty: 2 });
    await addUnitType(h.db, 'OUNCE', { onHandQty: 0, minStockQty: 2, isActive: false });
    const d = await dash();
    expect(d.inventory_aging).toEqual({ d0_90: 1, d90_180: 1, d180_365: 2, d365_plus: 3 });
    expect(d.dead_stock_count).toBe(2);
    expect(d.inventory.low_stock_alerts).toBe(2);
  });

  it('a lot with acquired_at NULL counts in no aging bucket', async () => {
    await rate();
    await addLot(h.db, { acquiredAt: null });
    const d = await dash();
    expect(d.inventory_aging).toEqual({ d0_90: 0, d90_180: 0, d180_365: 0, d365_plus: 0 });
    expect(d.inventory.pure_gold_by_karat).toEqual([{ karat: 'K18', grams_remaining: 10, lot_count: 1 }]);
  });
});

describe('money pulse (ports of test_dashboard)', () => {
  const KEYS = ['CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'OPENING_BALANCE_EQUITY', 'RENT_EXPENSE'] as const;
  async function gl() {
    await openPeriodRow(h.db, 2026, 6);
    const ids = await systemAccountIds(h.db, KEYS);
    const actor = await adminId(h.db);
    const usd = (key: (typeof KEYS)[number], debit = '0', credit = '0'): GlLineIn => ({ accountId: ids[key], baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
    return { ids, usd, post: (lines: GlLineIn[]) => postManual(h.db, actor, '2026-06-05', lines) };
  }

  it('cash balance 1188.99 over active accounts only; 0.00 with no accounts or lines', async () => {
    await rate();
    const { ids, usd, post } = await gl();
    await post([usd('RENT_EXPENSE', '10.00'), usd('OPENING_BALANCE_EQUITY', '0', '10.00')]);
    expect((await dash()).cash_bank_balance).toBe('0.00'); // the GL is live, no bank account
    await h.db.transaction((tx) => adoptSeededAccounts(tx));
    expect((await dash()).cash_bank_balance).toBe('0.00'); // accounts, no line on them
    await h.db.update(bankAccounts).set({ isActive: false }).where(eq(bankAccounts.glAccountId, ids.CASH_PETTY)); // retired: its lines must not count
    await post([
      usd('CASH', '1000.10'), usd('BANK', '250.05'), usd('CASH_PETTY', '40.40'),
      { accountId: ids.CASH_LBP, baseDebit: '11.17', moneyDebit: '1000000.00', currency: 'LBP', fxRate: '89500' },
      usd('OPENING_BALANCE_EQUITY', '0', '1301.72'),
    ]);
    await post([usd('BANK', '300.00'), usd('CASH', '0', '300.00')]); // a transfer nets to zero
    for (let i = 0; i < 30; i++) await post([usd('CASH', '0.10'), usd('OPENING_BALANCE_EQUITY', '0', '0.10')]);
    await post([usd('OPENING_BALANCE_EQUITY', '75.33'), usd('BANK', '0', '75.33')]);
    const d = await dash();
    expect(d.cash_bank_balance).toBe('1188.99');
    expect(d.vat_position).toEqual({ net_payable: '0.00', direction: 'NIL', period_label: 'Q2 2026' });
  }, 60_000);

  it('a dormant GL → cash_bank_balance and vat_position null', async () => {
    await rate();
    await h.db.transaction((tx) => adoptSeededAccounts(tx));
    const d = await dash();
    expect([d.cash_bank_balance, d.vat_position]).toEqual([null, null]);
  });

  it("receivables and payables in Python's keys; metal owed as JSON numbers", async () => {
    await rate();
    await addArInvoice(h.db, { invoiceDate: '2026-05-01', total: '100.00', subtotal: '100.00' }); // 45 days old
    const s = await addSupplier(h.db);
    await addPurchase(h.db, { supplierId: s.id, occurredAt: ago(5 * DAY), totalCashDue: '70.00' });
    await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '12.500' });
    const d = await dash();
    expect(d.receivables).toEqual({ total: '100.00', b0_30: '0.00', b31_60: '100.00', b61_90: '0.00', b90_plus: '0.00' });
    expect(d.payables_aging).toEqual({ cash_total: '70.00', b0_30: '70.00', b31_60: '0.00', b61_90: '0.00', b90_plus: '0.00', metal_owed_by_karat: { K21: 12.5 } });
  });
});

describe('loss prevention and recent rows', () => {
  it('loss prevention 1 void, 1 override, 1 order over the 10% limit', async () => {
    await seedRate(h.db, { rate24k: '80.00' });
    const actor = await firstUserId(h.db);
    await h.db.transaction(async (tx) => {
      await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.ORDER_VOID, actorUserId: actor, refType: 'order', refId: 'o1', payload: {} });
      await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET, actorUserId: actor, refType: 'rate', refId: 'r1', payload: {} });
    });
    await h.db.update(settings).set({ maxDiscountPercent: '10' });
    await addOrder(h.db);
    await addOrder(h.db, { discountPercent: '15' });
    await addOrder(h.db, { discountPercent: '10' }); // at the limit, not over it
    expect((await dash(Date.now())).loss_prevention).toEqual({ order_voids: 1, rate_overrides: 1, excess_discount_orders: 1 });
    await h.db.delete(settings); // no settings row: the limit is 0
    expect((await dash(Date.now())).loss_prevention.excess_discount_orders).toBe(2);
  });

  it("recent orders newest first with the cashier's name; recent purchases newest first, an undated one last with occurred_at null", async () => {
    await rate();
    const made: OrderRow[] = [];
    for (let i = 6; i >= 1; i--) made.push(await sale({ createdAt: ago(i * HOUR), status: i === 1 ? 'VOIDED' : 'COMPLETED', totalUsd: `${i}.00` }));
    const recent = (await dash()).recent_orders;
    expect(recent.map((o) => o.id)).toEqual(made.slice(1).reverse().map((o) => o.id));
    expect(recent[0]).toEqual({ id: made[5]!.id, order_number: made[5]!.orderNumber, status: 'VOIDED', total_usd: '1.00', cashier: 'Store Owner', created_at: '2026-06-15T08:00:00+00:00' });

    const s = await addSupplier(h.db, { name: 'Gold Co' });
    const older = await addPurchase(h.db, { supplierId: s.id, occurredAt: ago(3 * DAY), totalCashDue: '50.00' }, [{ itemKind: 'PURE_GOLD' }, { itemKind: 'PURE_GOLD' }]);
    const undated = await addPurchase(h.db, { supplierId: s.id, occurredAt: null, totalCashDue: '7.50' });
    const newer = await addPurchase(h.db, { supplierId: s.id, occurredAt: ago(DAY), totalCashDue: '20.00' }, [{ itemKind: 'PURE_GOLD' }]);
    expect((await dash()).recent_purchases).toEqual([
      { id: newer.id, supplier: 'Gold Co', occurred_at: '2026-06-14T09:00:00+00:00', total_cash_due: '20.00', item_count: 1 },
      { id: older.id, supplier: 'Gold Co', occurred_at: '2026-06-12T09:00:00+00:00', total_cash_due: '50.00', item_count: 2 },
      { id: undated.id, supplier: 'Gold Co', occurred_at: null, total_cash_due: '7.50', item_count: 0 },
    ]);
  });
});

describe('profitability (ports of test_dashboard, P9, R16)', () => {
  it('profitability 70.00, 28.00, 14.00 leaving out a line with no cost; null when no line has a cost', async () => {
    await rate();
    await sale({ createdAt: '2026-06-14T22:30:00Z', totalUsd: '250.00' }, [{ karat: 'K21', weightGrams: '5.000', finalPrice: '250.00', costBasisUsd: '180.00' }]);
    await sale({ totalUsd: '300.00' }, [{ karat: 'K21', weightGrams: '4.000', finalPrice: '300.00' }]);
    // since is the UTC date of the first costed sale (the Beirut day is the 15th)
    expect((await dash()).profitability).toEqual({ gross_profit: '70.00', gross_margin_pct: 28, profit_per_gram: '14.00', since: '2026-06-14' });
    await sale({ createdAt: ago(-8 * DAY), totalUsd: '300.00' }, [{ karat: 'K21', weightGrams: '4.000', finalPrice: '300.00' }]);
    const later = await dash(NOW + 8 * DAY + HOUR);
    expect([later.week_revenue, later.profitability]).toEqual(['300.00', null]);
  });

  it("the audit ring: 855.00 with a 300.00 stone costing 180.00, cost basis 450.00, 5.000 g, 10% off → gross_profit '139.50', gross_margin_pct 18.13, profit_per_gram '27.90' (Python 405.00)", async () => {
    await rate();
    await sale({ subtotal: '855.00', discountPercent: '10.00', discountAmount: '85.50', totalUsd: '769.50' }, [
      { productCode: 'RING', karat: 'K21', weightGrams: '5.000', finalPrice: '855.00', costBasisUsd: '450.00', stoneValueAtSale: '300.00', stoneCostAtSale: '180.00' },
    ]);
    expect((await dash()).profitability).toEqual({ gross_profit: '139.50', gross_margin_pct: 18.13, profit_per_gram: '27.90', since: '2026-06-15' });
  });

  it("a 0.100 g line at 100.05, 10% off, cost 50.00: gross_profit '40.04', profit_per_gram '400.45' (from the rounded gross: 400.40)", async () => {
    await rate();
    await sale({ subtotal: '100.05', discountPercent: '10.00', totalUsd: '90.05' }, [{ weightGrams: '0.100', finalPrice: '100.05', costBasisUsd: '50.00' }]);
    expect((await dash()).profitability).toEqual({ gross_profit: '40.04', gross_margin_pct: 44.47, profit_per_gram: '400.45', since: '2026-06-15' });
  });
});

describe('units and voids (P8)', () => {
  it('a 3-line order voided through POST /api/orders/{id}/void writes 4 ORDER_VOID rows and counts 1 (Python 4)', async () => {
    await seedRate(h.db, { rate24k: '80.00' });
    const cookie = await adminCookie(h.app);
    const o = await addOrder(h.db);
    for (const lineNo of [1, 2, 3]) {
      const c = await addUnitType(h.db, 'COIN', { onHandQty: 5 });
      await addOrderLine(h.db, o.id, { itemKind: 'COIN', coinTypeId: c.id, karat: 'K22', weightGrams: '8.000', lineNo });
    }
    const res = await h.app.inject({ method: 'POST', url: `/api/orders/${o.id}/void`, headers: { cookie }, payload: { reason: 'wrong size' } });
    expect(res.statusCode).toBe(200);
    expect(await ledgerRows(h.db, INVENTORY_EVENT.ORDER_VOID)).toHaveLength(4);
    expect((await dash(Date.now())).loss_prevention.order_voids).toBe(1);
  });

  it('two chains on one line count 2 units (Python 1); equal units → the higher revenue first', async () => {
    await rate();
    await sale({}, [{ productCode: 'CH-1', productName: 'Chain', karat: 'K18', quantity: 2, finalPrice: '200.00' }]);
    await sale({}, [{ productCode: 'R-1', productName: 'Ring', karat: 'K21', finalPrice: '300.00' }]);
    await sale({ createdAt: ago(2 * DAY) }, [{ productCode: 'R-1', productName: 'Ring', karat: 'K21', finalPrice: '300.00' }]);
    await sale({}, [{ productCode: 'A-1', productName: 'Anklet', karat: 'K18', finalPrice: '50.00' }]);
    for (const code of ['X-4', 'X-3', 'X-2', 'X-1']) await sale({}, [{ productCode: code, productName: 'X', karat: 'K18', finalPrice: '10.00' }]);
    await sale({ createdAt: ago(8 * DAY) }, [{ productCode: 'OLD', productName: 'Old', karat: 'K18', quantity: 9, finalPrice: '900.00' }]); // last week
    expect((await dash()).top_sellers).toEqual([
      { code: 'R-1', name: 'Ring', karat: 'K21', units: 2, revenue: '600.00' },
      { code: 'CH-1', name: 'Chain', karat: 'K18', units: 2, revenue: '200.00' },
      { code: 'A-1', name: 'Anklet', karat: 'K18', units: 1, revenue: '50.00' },
      { code: 'X-1', name: 'X', karat: 'K18', units: 1, revenue: '10.00' },
      { code: 'X-2', name: 'X', karat: 'K18', units: 1, revenue: '10.00' },
    ]);
  });
});

describe('partly refunded sales (open point 1, R5)', () => {
  it('3 coins at 100.00 (line cost basis 240.00; 8.000 g and making 10.00 each), one refunded through Phase 10\'s refund route → today_revenue 200.00, units 2, grams 16.000, making 20.00, gross profit 40.00 (Python: the order is left out)', async () => {
    await rate();
    const cookie = await adminCookie(h.app);
    const coin = await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '8.000', onHandQty: 0 });
    const o = await sale({ subtotal: '300.00', totalUsd: '300.00' }, [
      { itemKind: 'COIN', coinTypeId: coin.id, productCode: coin.code, productName: 'Coin', karat: 'K22', quantity: 3, weightGrams: '8.000', makingCharge: '10.00', finalPrice: '300.00', costBasisUsd: '240.00' },
    ]);
    const [line] = await h.db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
    const res = await h.app.inject({ method: 'POST', url: `/api/orders/${o.id}/items/${line!.id}/refund`, headers: { cookie }, payload: { quantity: 1 } });
    expect([res.statusCode, res.json().status, res.json().total_usd]).toEqual([200, 'PARTIALLY_REFUNDED', '200.00']);
    const d = await dash();
    expect([d.today_orders, d.today_revenue, d.week_revenue, d.chart_data[6]!.revenue, d.avg_invoice_value_today]).toEqual([1, '200.00', '200.00', '200.00', '200.00']);
    expect(d.top_sellers).toEqual([{ code: coin.code, name: 'Coin', karat: 'K22', units: 2, revenue: '200.00' }]);
    expect([d.gold_weight_sold_today_by_karat, d.making_charges_today, d.making_charges_week]).toEqual([[{ karat: 'K22', grams: 16 }], '20.00', '20.00']);
    expect(d.profitability).toEqual({ gross_profit: '40.00', gross_margin_pct: 20, profit_per_gram: '2.50', since: '2026-06-15' });
  });

  it('three rings on one line at 10% off, one returned: 1539.00, 2 units, 10.000 g, making 100.00, gross 279.00, 18.13, 27.90 (R5, decision 6)', async () => {
    await rate();
    await sale({ status: 'PARTIALLY_REFUNDED', subtotal: '1710.00', discountPercent: '10.00', discountAmount: '171.00', totalUsd: '1539.00' }, [
      {
        productCode: 'RING', productName: 'Ring', karat: 'K21', quantity: 3, weightGrams: '5.000', makingCharge: '50.00', finalPrice: '2565.00', costBasisUsd: '1350.00',
        stoneValueAtSale: '300.00', stoneCostAtSale: '180.00', refundedQty: 1, refundedAmount: '855.00',
      },
    ]);
    const d = await dash();
    expect([d.today_revenue, d.top_sellers, d.gold_weight_sold_today_by_karat, d.making_charges_today]).toEqual([
      '1539.00', [{ code: 'RING', name: 'Ring', karat: 'K21', units: 2, revenue: '1710.00' }], [{ karat: 'K21', grams: 10 }], '100.00',
    ]);
    expect(d.profitability).toEqual({ gross_profit: '279.00', gross_margin_pct: 18.13, profit_per_gram: '27.90', since: '2026-06-15' });
  });

  it('a partly refunded order of a ring (cost 450.00, K21) and a chain (no cost, K18), the ring refunded in full: top_sellers holds only the chain, the weight lists only K18, profitability is null (without the filter: a ring row with units 0, a K21 row with grams 0, a profitability block of 0.00)', async () => {
    await rate();
    await sale({ status: 'PARTIALLY_REFUNDED', subtotal: '200.00', totalUsd: '200.00' }, [
      { productCode: 'RING', productName: 'Ring', karat: 'K21', weightGrams: '5.000', makingCharge: '20.00', finalPrice: '855.00', costBasisUsd: '450.00', refundedQty: 1, refundedAmount: '855.00' },
      { productCode: 'CHAIN', productName: 'Chain', karat: 'K18', weightGrams: '3.000', makingCharge: '5.00', finalPrice: '200.00' },
    ]);
    const d = await dash();
    expect(d.top_sellers).toEqual([{ code: 'CHAIN', name: 'Chain', karat: 'K18', units: 1, revenue: '200.00' }]);
    expect([d.gold_weight_sold_today_by_karat, d.gold_weight_sold_week_by_karat, d.making_charges_today]).toEqual([[{ karat: 'K18', grams: 3 }], [{ karat: 'K18', grams: 3 }], '5.00']);
    expect(d.profitability).toBeNull();
  });

  it('a fully refunded order and a voided order count nowhere', async () => {
    await rate();
    await h.db.update(settings).set({ maxDiscountPercent: '10' });
    const line = { karat: 'K21', weightGrams: '5.000', makingCharge: '20.00', finalPrice: '500.00', costBasisUsd: '300.00' } as const;
    await sale({ status: 'REFUNDED', subtotal: '0.00', totalUsd: '0.00', discountPercent: '15' }, [{ ...line, refundedQty: 1, refundedAmount: '500.00' }]);
    await sale({ status: 'VOIDED', subtotal: '500.00', totalUsd: '500.00', discountPercent: '15', createdAt: ago(2 * HOUR) }, [line]);
    const d = await dash();
    expect([d.today_orders, d.today_revenue, d.week_revenue, d.avg_invoice_value_today, d.making_charges_week]).toEqual([0, '0.00', '0.00', '0.00', '0.00']);
    expect(d.chart_data.every((c) => c.revenue === '0.00')).toBe(true);
    expect([d.top_sellers, d.gold_weight_sold_week_by_karat, d.profitability, d.loss_prevention.excess_discount_orders]).toEqual([[], [], null, 0]);
    expect(d.recent_orders.map((o) => o.status)).toEqual(['REFUNDED', 'VOIDED']);
  });

  it('a partly refunded order over the discount limit counts as an excess-discount order', async () => {
    await rate();
    await h.db.update(settings).set({ maxDiscountPercent: '10' });
    await sale({ status: 'PARTIALLY_REFUNDED', discountPercent: '15' });
    expect((await dash()).loss_prevention.excess_discount_orders).toBe(1);
  });
});

describe('the rate', () => {
  it('an override sets inventory_value.rate_24k (81.17) but not gold_rate_24k (78.43), and is never stale', async () => {
    await rate('78.43', ago(10 * DAY)); // stale on its own
    await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '81.17', setBy: 'admin', setAt: ago(30 * DAY), isActive: true });
    await addLot(h.db, { karat: 'K24', weightGrams: '1.000', weightRemainingGrams: '1.000' });
    const d = await dash();
    expect([d.gold_rate_24k, d.inventory_value.rate_24k, d.inventory_value.pure_gold_usd, d.gold_rate_is_stale, d.gold_rate_fetched_at]).toEqual([
      '78.43', '81.17', '81.09', false, '2026-05-16T09:00:00+00:00',
    ]);
    await h.db.update(goldRateOverrides).set({ isActive: false });
    const live = await dash();
    expect([live.gold_rate_24k, live.inventory_value.rate_24k, live.gold_rate_is_stale, live.gold_rate_fetched_at]).toEqual(['78.43', '78.43', true, '2026-06-05T09:00:00+00:00']);
  });

  it("no rate at all → 503 with Phase 4's text", async () => {
    await expect(dash()).rejects.toMatchObject({ status: 503, detail: NO_RATE_DETAIL });
  });
});

describe('one snapshot, a fixed number of statements ([SCALE] 6, R23)', () => {
  it('the same number of statements for a small shop and for one with 200 more orders, lots and products', async () => {
    await rate();
    await openPeriodRow(h.db, 2026, 6);
    const ids = await systemAccountIds(h.db, ['CASH', 'SALES_REVENUE', 'VAT_PAYABLE']);
    await h.db.transaction((tx) => adoptSeededAccounts(tx));
    await postManual(h.db, await adminId(h.db), '2026-06-05', [
      { accountId: ids.CASH, baseDebit: '111.00', moneyDebit: '111.00' },
      { accountId: ids.SALES_REVENUE, baseCredit: '100.00', moneyCredit: '100.00' },
      { accountId: ids.VAT_PAYABLE, baseCredit: '11.00', moneyCredit: '11.00' },
    ]);
    await sale({}, [{ costBasisUsd: '5.00' }]);
    await addLot(h.db);
    await addProduct(h.db);
    await addPurchase(h.db, { totalCashDue: '10.00', occurredAt: ago(DAY) });
    const small = await countQueries(dash);
    expect([small.result.cash_bank_balance, small.result.vat_position]).toEqual(['111.00', { net_payable: '11.00', direction: 'PAYABLE', period_label: 'Q2 2026' }]);
    expect(Object.keys(small.result)).toEqual([
      'today_orders', 'today_revenue', 'week_revenue', 'prev_week_revenue', 'gold_rate_24k', 'gold_rate_is_stale', 'gold_rate_fetched_at', 'chart_data', 'top_sellers',
      'gold_weight_sold_today_by_karat', 'gold_weight_sold_week_by_karat', 'avg_invoice_value_today', 'making_charges_today', 'making_charges_week', 'recent_orders',
      'inventory', 'inventory_value', 'inventory_aging', 'dead_stock_count', 'recent_purchases', 'receivables', 'payables_aging', 'cash_bank_balance', 'vat_position',
      'loss_prevention', 'profitability',
    ]);

    const cashier = await firstUserId(h.db);
    const n = Array.from({ length: 200 }, (_, i) => i);
    const karat = (i: number) => (['K18', 'K21', 'K22', 'K24'] as const)[i % 4]!;
    const bulk = n.map((i) => ({
      id: newId(), orderNumber: `BULK-${i}`, status: 'COMPLETED' as const, paymentMethod: 'CASH' as const, cashierId: cashier, subtotal: '10.00', vatPercent: '0.00',
      vatAmount: '0.00', totalUsd: '10.00', totalLbp: '900000.00', lbpExchangeRate: '90000.00', createdAt: ago((i % 14) * DAY + HOUR),
    }));
    await h.db.insert(orders).values(bulk);
    await h.db.insert(orderItems).values(bulk.map((o, i) => ({
      id: newId(), orderId: o.id, productCode: `B-${i % 7}`, productName: 'Bulk', karat: karat(i), weightGrams: '1.000', goldRateAtSale: '100.00', marginPercent: '0.00',
      makingCharge: '1.00', finalPrice: '10.00', costBasisUsd: i % 2 ? '5.00' : null, lineNo: 1,
    })));
    await h.db.insert(goldLots).values(n.map((i) => ({
      id: newId(), karat: karat(i), weightGrams: '1.000', weightRemainingGrams: '1.000', source: 'SEED' as const, costBasisUsd: '0.00', isDepleted: false, acquiredAt: ago(i * 3 * DAY),
    })));
    await h.db.insert(products).values(n.map((i) => ({
      id: newId(), code: `BULK-${i}`, nameEn: 'Bulk', nameAr: '', category: 'Rings', karat: karat(i), weightGrams: '1.000', marginPercent: '0.00', makingCharge: '0.00',
      photos: [], isActive: true, status: 'AVAILABLE' as const, onHandQty: 1, createdAt: ago(i * 3 * DAY),
    })));
    const large = await countQueries(dash);
    expect(large.result.today_orders).toBe(small.result.today_orders + 15); // 200 orders over 14 days: 15 today
    expect(large.queries).toBe(small.queries);
    // BEGIN, the rate, sales, line figures, top sellers, profit, recent orders, lots, stock, purchases, AR 1, AP 3, GL, VAT 2, loss prevention, COMMIT
    expect(small.queries).toBe(19);
    expect([small.texts[0], small.texts.at(-1)]).toEqual(['begin isolation level repeatable read read only', 'commit']);
  }, 60_000);

  it("apAging(tx) inside a snapshot does not see a purchase committed after the snapshot's first read; the /aging route afterwards does", async () => {
    const s = await addSupplier(h.db);
    await addPurchase(h.db, { supplierId: s.id, occurredAt: '2026-06-10T09:00:00Z', totalCashDue: '100.00' });
    const inside = await readSnapshot(h.db, async (tx) => {
      await tx.execute(sql`SELECT 1`); // the snapshot is taken here
      await addPurchase(h.db, { supplierId: s.id, occurredAt: '2026-06-12T09:00:00Z', totalCashDue: '40.00' }); // another connection, committed
      return countQueries(() => apAging(tx, '2026-06-15'));
    });
    expect([inside.result.cash_total, inside.queries]).toEqual(['100.00', 3]);
    const route = await h.app.inject({ method: 'GET', url: '/api/accounting/ap/aging?as_of=2026-06-15', headers: { cookie: await adminCookie(h.app) } });
    expect([route.statusCode, route.json().cash_total]).toEqual([200, '140.00']);
  });
});
