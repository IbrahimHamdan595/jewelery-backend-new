import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adoptSeededAccounts } from '../../../src/core/bank.js';
import { systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { NO_RATE_DETAIL } from '../../../src/core/gold-rate.js';
import { appendInventoryEvent, INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { glAccounts } from '../../../src/db/schema.js';
import { adminCookie, roleCookie, seedRate, type Harness } from '../../helpers/app.js';
import { addArInvoice } from '../../helpers/ar.js';
import { addLot, addProduct, addUnitType, firstUserId } from '../../helpers/catalog.js';
import { accountingHarness, adminId, openPeriodRow, postManual } from '../../helpers/gl.js';
import { postOrder } from '../../helpers/orders.js';
import { addOrder, addOrderLine, addPurchase, addSupplier, addSupplierBalance } from '../../helpers/stock.js';

const URL = '/api/reports/dashboard';
const HOUR = 3_600_000;
// the route reads Date.now(): the fixtures are built from the real clock, an hour back at most
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

// Python's _PAYLOAD_KEYS (app/api/reports.py)
const PAYLOAD_KEYS = [
  'today_orders', 'today_revenue', 'week_revenue', 'prev_week_revenue', 'gold_rate_24k', 'gold_rate_is_stale', 'gold_rate_fetched_at', 'chart_data',
  'top_sellers', 'gold_weight_sold_today_by_karat', 'gold_weight_sold_week_by_karat', 'avg_invoice_value_today', 'making_charges_today',
  'making_charges_week', 'recent_orders', 'inventory', 'inventory_value', 'inventory_aging', 'dead_stock_count', 'recent_purchases', 'receivables',
  'payables_aging', 'cash_bank_balance', 'vat_position', 'loss_prevention', 'profitability',
];

// Python's _MONEY_PATHS, _NUMBER_PATHS and _OTHER_PATHS (tests/test_dashboard_concurrent.py), verbatim
const MONEY_PATHS = new Set([
  'today_revenue', 'week_revenue', 'prev_week_revenue', 'avg_invoice_value_today', 'gold_rate_24k', 'chart_data[].revenue', 'top_sellers[].revenue',
  'making_charges_today', 'making_charges_week', 'recent_orders[].total_usd', 'inventory_value.total_usd', 'inventory_value.pure_gold_usd',
  'inventory_value.coins_usd', 'inventory_value.ounces_usd', 'inventory_value.products_usd', 'inventory_value.rate_24k', 'recent_purchases[].total_cash_due',
  'receivables.total', 'receivables.b0_30', 'receivables.b31_60', 'receivables.b61_90', 'receivables.b90_plus',
  'payables_aging.cash_total', 'payables_aging.b0_30', 'payables_aging.b31_60', 'payables_aging.b61_90', 'payables_aging.b90_plus',
  'cash_bank_balance', 'vat_position.net_payable', 'profitability.gross_profit', 'profitability.profit_per_gram',
]);
const NUMBER_PATHS = new Set([
  'today_orders', 'top_sellers[].units', 'dead_stock_count', 'recent_purchases[].item_count', 'gold_weight_sold_today_by_karat[].grams',
  'gold_weight_sold_week_by_karat[].grams', 'inventory.pure_gold_by_karat[].grams_remaining', 'inventory.pure_gold_by_karat[].lot_count',
  'inventory.coins.on_hand_total', 'inventory.coins.distinct_types', 'inventory.ounces.on_hand_total', 'inventory.ounces.distinct_types',
  'inventory.low_stock_alerts', 'inventory_aging.d0_90', 'inventory_aging.d90_180', 'inventory_aging.d180_365', 'inventory_aging.d365_plus',
  'payables_aging.metal_owed_by_karat.{karat}', 'loss_prevention.order_voids', 'loss_prevention.rate_overrides', 'loss_prevention.excess_discount_orders',
  'profitability.gross_margin_pct',
]);
const OTHER_PATHS = new Set([
  'gold_rate_is_stale', 'gold_rate_fetched_at', 'chart_data[].date', 'chart_data[].is_today', 'top_sellers[].code', 'top_sellers[].name',
  'top_sellers[].karat', 'gold_weight_sold_today_by_karat[].karat', 'gold_weight_sold_week_by_karat[].karat', 'recent_orders[].id',
  'recent_orders[].order_number', 'recent_orders[].status', 'recent_orders[].cashier', 'recent_orders[].created_at', 'inventory.pure_gold_by_karat[].karat',
  'inventory_value.method', 'recent_purchases[].id', 'recent_purchases[].supplier', 'recent_purchases[].occurred_at', 'vat_position.direction',
  'vat_position.period_label', 'profitability.since',
]);
const MONEY_STRING = /^-?\d+\.\d{2}$/;

/** Python's _leaves: every scalar with its path; list items share one `[]` path. */
function leaves(node: unknown, path = ''): [string, unknown][] {
  if (Array.isArray(node)) return node.flatMap((v) => leaves(v, `${path}[]`));
  if (node !== null && typeof node === 'object') {
    return Object.entries(node).flatMap(([k, v]) => leaves(v, `${path ? `${path}.` : ''}${path === 'payables_aging.metal_owed_by_karat' ? '{karat}' : k}`));
  }
  return [[path, node]];
}

/** Python's _assert_no_money_as_number; returns the paths seen. */
function classify(payload: unknown): Set<string> {
  const seen = leaves(payload).filter(([, v]) => v !== null);
  for (const [path, value] of seen) {
    if (MONEY_PATHS.has(path)) expect(value, path).toSatisfy((v: unknown) => typeof v === 'string' && MONEY_STRING.test(v));
    else if (typeof value === 'number') expect(NUMBER_PATHS.has(path), `${path} = ${value}: a number not classified as non-monetary`).toBe(true);
    else expect(OTHER_PATHS.has(path), `${path} = ${String(value)}: unclassified leaf`).toBe(true);
  }
  return new Set(seen.map(([p]) => p));
}

describe('GET /api/reports/dashboard: access and the dormant shop', () => {
  let h: Harness;
  let admin: string;
  const get = (cookie?: string, url = URL) => h.app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });

  beforeAll(async () => {
    h = await accountingHarness();
    admin = await adminCookie(h.app);
  }, 30_000);
  afterAll(() => h.close());

  it("no rate → 503 with Phase 4's text", async () => {
    const res = await get(admin);
    expect([res.statusCode, res.json()]).toEqual([503, { detail: NO_RATE_DETAIL }]);
    await seedRate(h.db, { rate24k: '80.00', fetchedAt: ago(HOUR) });
    h.app.goldRates.invalidate();
  });

  it("401 without a session; a cashier and an accountant → 403 'Admin access required'; an admin → 200", async () => {
    const res = await get();
    expect([res.statusCode, res.json()]).toEqual([401, { detail: 'Not authenticated' }]);
    for (const role of ['CASHIER', 'ACCOUNTANT'] as const) {
      const denied = await get(await roleCookie(h.app, h.db, role));
      expect([role, denied.statusCode, denied.json()]).toEqual([role, 403, { detail: 'Admin access required' }]);
    }
    expect((await get(admin)).statusCode).toBe(200);
  });

  it("the payload's keys are Python's _PAYLOAD_KEYS, in order", async () => {
    expect(Object.keys((await get(admin)).json())).toEqual(PAYLOAD_KEYS);
  });

  it('the dormant shop: no money leaf is a number; cash, VAT and profitability are null', async () => {
    const body = (await get(admin)).json();
    const seen = classify(body);
    expect([body.today_revenue, body.receivables.total, body.cash_bank_balance, body.vat_position, body.profitability]).toEqual(['0.00', '0.00', null, null, null]);
    expect(seen.has('cash_bank_balance')).toBe(false);
  });

  it('a trailing slash → 404', async () => {
    expect((await get(admin, `${URL}/`)).statusCode).toBe(404);
  });
});

describe('GET /api/reports/dashboard: a shop with every tile filled', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await accountingHarness();
    await seedRate(h.db, { rate24k: '80.00', fetchedAt: ago(HOUR) });
    const actor = await firstUserId(h.db);
    const sale = await addOrder(h.db, { createdAt: ago(1000), totalUsd: '300.00', subtotal: '300.00', discountPercent: '15' });
    await addOrderLine(h.db, sale.id, { lineNo: 1, karat: 'K21', quantity: 2, weightGrams: '5.000', makingCharge: '25.00', finalPrice: '300.00', costBasisUsd: '200.00' });
    await h.db.transaction((tx) => appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.ORDER_VOID, actorUserId: actor, refType: 'order', refId: 'o1', payload: {} }));
    await addLot(h.db, { karat: 'K24', weightGrams: '10.000', weightRemainingGrams: '10.000', acquiredAt: ago(400 * 24 * HOUR) });
    await addProduct(h.db, { karat: 'K21', weightGrams: '4.000', onHandQty: 1, minStockQty: 5, createdAt: ago(400 * 24 * HOUR), costBasisUsd: '250.00' });
    await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '8.000', onHandQty: 3 });
    await addUnitType(h.db, 'OUNCE', { karat: 'K24', weightGrams: '31.100', onHandQty: 1 });
    await addArInvoice(h.db, { invoiceDate: ago(45 * 24 * HOUR).slice(0, 10), total: '100.00', subtotal: '100.00' });
    const s = await addSupplier(h.db, { name: 'Gold Co' });
    await addPurchase(h.db, { supplierId: s.id, occurredAt: ago(5 * 24 * HOUR), totalCashDue: '70.00' }, [{ itemKind: 'PURE_GOLD' }]);
    await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '12.500' });
    // a live GL: one entry and an adopted cash account
    await h.db.transaction((tx) => adoptSeededAccounts(tx));
    const now = new Date();
    await openPeriodRow(h.db, now.getUTCFullYear(), now.getUTCMonth() + 1);
    const ids = await systemAccountIds(h.db, ['CASH', 'OPENING_BALANCE_EQUITY']);
    const line = (key: 'CASH' | 'OPENING_BALANCE_EQUITY', debit: string, credit: string): GlLineIn => ({ accountId: ids[key], baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
    await postManual(h.db, await adminId(h.db), now.toISOString().slice(0, 10), [line('CASH', '125.50', '0'), line('OPENING_BALANCE_EQUITY', '0', '125.50')]);
  }, 60_000);
  afterAll(() => h.close());

  it('every money leaf is a string ^-?\\d+\\.\\d{2}$; grams, units and gross_margin_pct are numbers', async () => {
    const res = await h.app.inject({ method: 'GET', url: URL, headers: { cookie: await adminCookie(h.app) } });
    expect(res.statusCode).toBe(200);
    // the rich fixture reaches every leaf, so the classification is not vacuous
    expect(classify(res.json())).toEqual(new Set([...MONEY_PATHS, ...NUMBER_PATHS, ...OTHER_PATHS]));
    expect(res.body).toContain('"today_revenue":"300.00"');
    expect(res.body).toContain('"cash_bank_balance":"125.50"');
    expect(res.body).toContain('"gross_margin_pct":');
  });
});

describe('GET /api/reports/dashboard: R-4', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await accountingHarness();
  }, 30_000);
  afterAll(() => h.close());

  it("GL live with VAT_RECEIVABLE missing → 422 'GL system account VAT_RECEIVABLE not seeded' (R-4; Python 500)", async () => {
    await seedRate(h.db, { rate24k: '80.00', fetchedAt: ago(HOUR) });
    const now = new Date();
    await openPeriodRow(h.db, now.getUTCFullYear(), now.getUTCMonth() + 1);
    const ids = await systemAccountIds(h.db, ['CASH', 'OPENING_BALANCE_EQUITY']);
    const line = (key: 'CASH' | 'OPENING_BALANCE_EQUITY', debit: string, credit: string): GlLineIn => ({ accountId: ids[key], baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
    await postManual(h.db, await adminId(h.db), now.toISOString().slice(0, 10), [line('CASH', '5', '0'), line('OPENING_BALANCE_EQUITY', '0', '5')]);
    await h.db.delete(glAccounts).where(eq(glAccounts.systemKey, 'VAT_RECEIVABLE'));
    const res = await h.app.inject({ method: 'GET', url: URL, headers: { cookie: await adminCookie(h.app) } });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'GL system account VAT_RECEIVABLE not seeded' }]);
  });
});

describe('GET /api/reports/dashboard: pieces a PENDING order holds', () => {
  it('keep their stock value and the coin and bar counts until the order is paid; cancelling keeps them too', async () => {
    const h = await accountingHarness();
    try {
      await seedRate(h.db, { rate24k: '100.00', fetchedAt: ago(HOUR / 60) });
      const admin = await adminCookie(h.app);
      const send = (url: string, payload: object) => h.app.inject({ method: 'POST', url, headers: { cookie: admin }, payload });
      const value = async () => {
        const { inventory_value: v, inventory: i } = (await h.app.inject({ method: 'GET', url: URL, headers: { cookie: admin } })).json();
        return [v.products_usd, v.coins_usd, v.ounces_usd, i.coins.on_hand_total, i.ounces.on_hand_total];
      };
      const p = await addProduct(h.db, { karat: 'K21', weightGrams: '4.000', onHandQty: 1, costBasisUsd: '250.00' });
      const c = await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '8.000', onHandQty: 1 });
      const o = await addUnitType(h.db, 'OUNCE', { karat: 'K24', weightGrams: '10.000', onHandQty: 1 });
      const order = async () => {
        const res = await postOrder(h.app, admin, {
          items: [{ product_id: p.id }, { item_kind: 'COIN', coin_type_id: c.id }, { item_kind: 'OUNCE', ounce_type_id: o.id }],
        });
        expect(res.statusCode, res.body).toBe(201);
        return res.json<{ id: string }>().id;
      };
      const all = ['250.00', '733.60', '999.00', 1, 1];
      expect(await value()).toEqual(all);
      const cancelled = await order();
      expect(await value()).toEqual(all);
      expect((await send(`/api/orders/${cancelled}/cancel`, { reason: 'left' })).statusCode).toBe(200);
      expect(await value()).toEqual(all);
      expect((await send(`/api/orders/${await order()}/pay`, { payment_method: 'CASH' })).statusCode).toBe(200);
      expect(await value()).toEqual(['0.00', '0.00', '0.00', 0, 0]);
    } finally {
      await h.close();
    }
  }, 30_000);
});
