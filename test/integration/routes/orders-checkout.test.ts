import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { isoformat } from '../../../src/core/datetime-out.js';
import { NO_RATE_DETAIL } from '../../../src/core/gold-rate.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { coinTypes, glEntrySequence, goldRateHistory, goldRateOverrides, orderItems, orders, ounceTypes, products, settings } from '../../../src/db/schema.js';
import { newId } from '../../../src/core/ids.js';
import { addUser, adminCookie, childInsert, harness, orderLineSql, ledgerRows, login, seedRate, sessionOf, type Harness } from '../../helpers/app.js';
import { addCustomer } from '../../helpers/ar.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { countQueries, glState, issues } from '../../helpers/gl.js';
import { postOrder } from '../../helpers/orders.js';
import { addOrder } from '../../helpers/stock.js';
import { lockStockRows } from '../../../src/core/orders.js';

let h: Harness;
let admin: string;
let cashier: string;
let cashierId: string;
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  const u = await addUser(h.db, { email: 'till-checkout@example.test', password: 'Role-Pass-2026', name: 'Nora Till' });
  cashierId = u.id;
  cashier = sessionOf(await login(h.app, u.email, 'Role-Pass-2026'));
});
afterAll(() => h.close());

const setRate = async (rate24K: string) => {
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K, setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
};
const setSettings = (over: Partial<typeof settings.$inferInsert>) => h.db.update(settings).set(over).where(eq(settings.id, 'singleton'));
beforeEach(async () => {
  await setRate('100.00');
  await setSettings({ vatPercent: '11', lbpExchangeRate: '89500', maxDiscountPercent: '10', markupK18: '0', accountingAutoPostEnabled: false });
});

const post = (body: unknown, cookie: string | null = cashier) => postOrder(h.app, cookie, body as Record<string, unknown>);
const detail = (res: { json(): unknown }) => (res.json() as { detail: unknown }).detail;
const cart = (lines: unknown[], over: Record<string, unknown> = {}) => ({ items: lines, ...over });
const payReq = (id: string, body: unknown) => h.app.inject({ method: 'POST', url: `/api/orders/${id}/pay`, headers: { cookie: cashier }, payload: body as object });
const prodLine = (id: string, quantity = 1) => ({ item_kind: 'PRODUCT', product_id: id, quantity });
const unitLine = (kind: 'COIN' | 'OUNCE', id: string, quantity = 1) => ({ item_kind: kind, [kind === 'COIN' ? 'coin_type_id' : 'ounce_type_id']: id, quantity });

// at rate 100.00: the K22 coin is 4.000 g × (91.70 + 8.30 markup) + 100 = 500.00; the product K18 10.000 g is 100 × 0.750 × 10 = 750.00
const coin = (over: Partial<typeof coinTypes.$inferInsert> = {}) =>
  addUnitType(h.db, 'COIN', { weightGrams: '4.000', markupPerGram: '8.3000', marginMode: 'USD', marginValue: '100.00', onHandQty: 10, ...over });
const bar = (over: Partial<typeof coinTypes.$inferInsert> = {}) =>
  addUnitType(h.db, 'OUNCE', { weightGrams: '4.000', markupPerGram: '8.3000', marginMode: 'PERCENT', marginValue: '25.00', onHandQty: 10, ...over });
const piece = (over: Partial<typeof products.$inferInsert> = {}) => addProduct(h.db, { weightGrams: '10.000', onHandQty: 5, ...over });

const qty = async (table: 'products' | 'coins' | 'ounces', id: string) => {
  const t = table === 'products' ? products : table === 'coins' ? coinTypes : ounceTypes;
  const [r] = await h.db.select().from(t).where(eq(t.id, id));
  return r!;
};
/** Everything a refused checkout must leave alone. */
async function books() {
  const n = async (t: typeof orders | typeof orderItems | typeof products | typeof coinTypes | typeof ounceTypes) => (await h.db.select({ n: count() }).from(t))[0]!.n;
  const stock = [...(await h.db.select().from(products)), ...(await h.db.select().from(coinTypes)), ...(await h.db.select().from(ounceTypes))].map((r) => [r.id, r.onHandQty, r.updatedAt]);
  return { orders: await n(orders), lines: await n(orderItems), stock, gl: await glState(h.db) };
}
const refused = async (body: unknown, status: number, want: unknown) => {
  const before = await books();
  const res = await post(body);
  expect([res.statusCode, detail(res)]).toEqual([status, want]);
  expect(await books()).toEqual(before);
};

describe('POST /api/orders: totals', () => {
  it('2_1: coin 500.00 × 2 at 10% → 1000.00 / 110.00 / 100.00 / 1010.00, LBP 90395000.00; every key, exact strings', async () => {
    const c = await coin();
    const res = await post(cart([unitLine('COIN', c.id, 2)], { discount_percent: 10, customer_name: 'Sam' }));
    expect(res.statusCode).toBe(201);
    const o = res.json() as Record<string, unknown> & { items: Record<string, unknown>[] };
    expect(Object.keys(o)).toEqual([
      'id', 'order_number', 'status', 'payment_method', 'customer_name', 'cashier_id', 'cashier', 'subtotal', 'vat_percent', 'vat_amount',
      'discount_percent', 'discount_amount', 'total_usd', 'total_lbp', 'lbp_exchange_rate', 'voided_at', 'voided_by', 'void_reason',
      'paid_at', 'paid_by', 'paid_by_user', 'customer_id', 'customer', 'created_at', 'items',
    ]);
    expect(o).toMatchObject({
      status: 'PENDING', payment_method: null, paid_at: null, paid_by: null, paid_by_user: null, customer_id: null, customer: null, customer_name: 'Sam', cashier_id: cashierId, cashier: { id: cashierId, name: 'Nora Till', email: 'till-checkout@example.test' },
      subtotal: '1000.00', vat_percent: '11.00', vat_amount: '110.00', discount_percent: '10.00', discount_amount: '100.00', total_usd: '1010.00',
      total_lbp: '90395000.00', lbp_exchange_rate: '89500.00', voided_at: null, voided_by: null, void_reason: null,
    });
    expect(o.items).toEqual([
      {
        id: expect.any(String), item_kind: 'COIN', product_id: null, coin_type_id: c.id, ounce_type_id: null, quantity: 2, product_code: c.code, product_name: c.nameEn, product_name_ar: null,
        karat: 'K22', weight_grams: '4.000', gold_rate_at_sale: '100.00', margin_percent: null, making_charge: '0.00', final_price: '1000.00',
        stone_value_at_sale: null, stone_cost_at_sale: null, refunded_qty: 0, refunded_amount: '0.00', refunded_at: null,
      },
    ]);
    const [line] = await h.db.select().from(orderItems).where(eq(orderItems.orderId, o.id as string));
    expect(line).toMatchObject({ lineNo: 1, costBasisUsd: '733.60' }); // 100.00 × 4.000 × 0.917 × 2
  });

  it('a bar in PERCENT mode keeps its margin on the line (the cashier is not shown it)', async () => {
    const b = await bar();
    const res = await post(cart([unitLine('OUNCE', b.id)]));
    expect(res.statusCode).toBe(201);
    expect(res.json().items[0]).toMatchObject({ item_kind: 'OUNCE', ounce_type_id: b.id, margin_percent: null, final_price: '500.00' });
    const [line] = await h.db.select().from(orderItems).where(eq(orderItems.orderId, res.json().id));
    expect(line!.marginPercent).toBe('25.00');
  });

  it('zero discount is unaffected: 1000.00 + 110.00 VAT = 1110.00', async () => {
    const c = await coin();
    const o = (await post(cart([unitLine('COIN', c.id, 2)]))).json();
    expect(o).toMatchObject({ subtotal: '1000.00', vat_amount: '110.00', discount_percent: '0.00', discount_amount: '0.00', total_usd: '1110.00', total_lbp: '99345000.00' });
  });

  it('VAT ties round to even: 1.50 × 11% = 0.165 → 0.16', async () => {
    const p = await piece({ weightGrams: '0.010' }); // 100 × 0.750 × 0.010 = 0.75
    const o = (await post(cart([prodLine(p.id, 2)]))).json();
    expect(o).toMatchObject({ subtotal: '1.50', vat_amount: '0.16', total_usd: '1.66', total_lbp: '148570.00' });
  });

  it('a diamond product includes its stone value, and the line keeps the stone value and cost (the cashier is not shown the cost)', async () => {
    const p = await piece({ stoneValueUsd: '200.00', stoneCostUsd: '120.00', costBasisUsd: '400.00' });
    const o = (await post(cart([prodLine(p.id)]))).json();
    expect(o.items[0]).toMatchObject({ final_price: '950.00', stone_value_at_sale: '200.00', stone_cost_at_sale: null, margin_percent: null, making_charge: '0.00' });
    const [line] = await h.db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
    expect([line!.costBasisUsd, line!.stoneCostAtSale]).toEqual(['400.00', '120.00']); // the product's cost, not the formula
  });

  it("the till's own body: discount 10, 12.5 and 0 as numbers, customer_name and stale_rate_ack null", async () => {
    await setSettings({ maxDiscountPercent: '20' });
    const c = await coin();
    for (const [d, pct, amount] of [[10, '10.00', '50.00'], [12.5, '12.50', '62.50'], [0, '0.00', '0.00']] as const) {
      const res = await post({
        items: [{ item_kind: 'COIN', product_id: null, coin_type_id: c.id, ounce_type_id: null, quantity: 1 }],
        customer_name: null, customer_id: null, discount_percent: d, stale_rate_ack: null,
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ status: 'PENDING', payment_method: null, customer_name: null, discount_percent: pct, discount_amount: amount });
    }
  });

  it.each(['CASH', 'CARD', 'MIXED'] as const)('%s is accepted at payment and echoed; the order is COMPLETED, paid by the cashier', async (pm) => {
    const c = await coin();
    const created = await post(cart([unitLine('COIN', c.id)], { payment_method: pm })); // ignored here: the cashier picks it
    expect([created.statusCode, created.json().payment_method]).toEqual([201, null]);
    const res = await payReq(created.json().id, { payment_method: pm });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'COMPLETED', payment_method: pm, paid_by: cashierId, paid_by_user: { id: cashierId, name: 'Nora Till' } });
    expect(res.json().paid_at).toEqual(expect.any(String));
  });

  it('a cashier and an admin get in; no session → 401; a trailing slash → 404', async () => {
    const c = await coin();
    expect((await post(cart([unitLine('COIN', c.id)]), admin)).statusCode).toBe(201);
    const none = await post(cart([unitLine('COIN', c.id)]), null);
    expect([none.statusCode, none.json()]).toEqual([401, { detail: 'Not authenticated' }]);
    const slash = await h.app.inject({ method: 'POST', url: '/api/orders/', headers: { cookie: cashier }, payload: cart([unitLine('COIN', c.id)]) });
    expect(slash.statusCode).toBe(404);
  });

  it('a named customer on a cash sale is stored on the order', async () => {
    const c = await coin();
    const cust = await addCustomer(h.db);
    const res = await post(cart([unitLine('COIN', c.id)], { customer_id: cust.id }));
    expect(res.statusCode).toBe(201);
    const [row] = await h.db.select().from(orders).where(eq(orders.id, res.json().id));
    expect(row!.customerId).toBe(cust.id);
  });
});

describe('POST /api/orders: stock', () => {
  it('3_2: 3 of a product → stock 5 → 2, still AVAILABLE; its ledger row says so', async () => {
    const p = await piece();
    const res = await post(cart([prodLine(p.id, 3)]));
    expect(res.statusCode).toBe(201);
    expect(await qty('products', p.id)).toMatchObject({ onHandQty: 2, status: 'AVAILABLE' });
    const [row] = (await ledgerRows(h.db, INVENTORY_EVENT.SALE_PRODUCT)).filter((r) => r.refId === p.id);
    expect(row!.payload).toMatchObject({ qty_after: 2, status_after: 'AVAILABLE', quantity: 3 });
  });

  it('selling all sets status SOLD', async () => {
    const p = await piece();
    expect((await post(cart([prodLine(p.id, 5)]))).statusCode).toBe(201);
    expect(await qty('products', p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
  });

  it('3_6: overselling → 409 with the counts; nothing written', async () => {
    const p = await piece();
    await refused(cart([prodLine(p.id, 6)]), 409, `Insufficient stock for ${p.code}: requested 6, on hand 5`);
    const c = await coin({ onHandQty: 2 });
    await refused(cart([unitLine('COIN', c.id, 3)]), 409, `Insufficient stock for ${c.code}: requested 3, on hand 2`);
    const b = await bar({ onHandQty: 0 });
    await refused(cart([unitLine('OUNCE', b.id, 1)]), 409, `Insufficient stock for ${b.code}: requested 1, on hand 0`);
  });

  it('the same product on two lines sees the first line sale: 3 + 3 of 5 → the second says on hand 2', async () => {
    const p = await piece();
    await refused(cart([prodLine(p.id, 3), prodLine(p.id, 3)]), 409, `Insufficient stock for ${p.code}: requested 3, on hand 2`);
    const c = await coin({ onHandQty: 10 });
    const res = await post(cart([unitLine('COIN', c.id, 4), unitLine('COIN', c.id, 6)]));
    expect(res.statusCode).toBe(201);
    expect((await qty('coins', c.id)).onHandQty).toBe(0);
    const rows = (await ledgerRows(h.db, INVENTORY_EVENT.SALE_COIN)).filter((r) => r.refId === c.id);
    expect(rows.map((r) => (r.payload as { qty_after: number }).qty_after)).toEqual([6, 0]);
  });

  it('the first failing line wins: a bad line 2 after a good line 1 → line 2 error, line 1 stock untouched', async () => {
    const p = await piece();
    const before = (await qty('products', p.id)).onHandQty;
    await refused(cart([prodLine(p.id, 1), { item_kind: 'PRODUCT', product_id: 'nope', quantity: 1 }]), 400, 'Invalid product nope');
    expect((await qty('products', p.id)).onHandQty).toBe(before);
    const c = await coin({ onHandQty: 1 });
    await refused(cart([unitLine('COIN', c.id, 2), { item_kind: 'GEM' }]), 409, `Insufficient stock for ${c.code}: requested 2, on hand 1`);
  });
});

describe('POST /api/orders: refusals, each writes nothing', () => {
  it('settings missing → 500, before the empty cart', async () => {
    const [saved] = await h.db.select().from(settings);
    await h.db.delete(settings);
    try {
      await refused(cart([]), 500, 'Settings not configured');
    } finally {
      await h.db.insert(settings).values(saved!);
    }
  });

  it('empty cart → 400; no gold rate → 503', async () => {
    await refused(cart([]), 400, 'Order must have at least one item');
    const c = await coin();
    await h.db.delete(goldRateOverrides);
    await h.db.delete(goldRateHistory);
    h.app.goldRates.invalidate();
    await refused(cart([unitLine('COIN', c.id)]), 503, NO_RATE_DETAIL);
  });

  it('every 400, 409 and 422 line text', async () => {
    const p = await piece();
    const melted = await piece({ status: 'MELTED' });
    const inactiveStatus = await piece({ status: 'INACTIVE' });
    const off = await piece({ isActive: false });
    const c = await coin();
    const offCoin = await coin({ isActive: false });
    const b = await bar();
    const offBar = await bar({ isActive: false });
    const cases: [unknown[], number, string][] = [
      [[{ item_kind: 'GEM', product_id: p.id }], 400, "Unknown item_kind 'GEM'"],
      [[{ item_kind: 'product', product_id: p.id }], 400, "Unknown item_kind 'product'"],
      [[{ item_kind: 'PRODUCT' }], 400, 'PRODUCT line requires product_id'],
      [[{ product_id: '' }], 400, 'PRODUCT line requires product_id'],
      [[{ item_kind: 'COIN' }], 400, 'COIN line requires coin_type_id'],
      [[{ item_kind: 'OUNCE' }], 400, 'OUNCE line requires ounce_type_id'],
      [[prodLine(p.id, 0)], 400, 'quantity must be >= 1'],
      [[unitLine('COIN', c.id, -1)], 400, 'quantity must be >= 1'],
      [[unitLine('OUNCE', b.id, 0)], 400, 'quantity must be >= 1'],
      [[unitLine('COIN', c.id, 101)], 422, 'quantity must be <= 100 per line'],
      [[unitLine('OUNCE', b.id, 101)], 422, 'quantity must be <= 100 per line'],
      [[prodLine('nope')], 400, 'Invalid product nope'],
      [[unitLine('COIN', 'nope')], 400, 'Invalid coin_type nope'],
      [[unitLine('OUNCE', 'nope')], 400, 'Invalid ounce_type nope'],
      [[prodLine(off.id)], 400, `Invalid product ${off.id}`],
      [[unitLine('COIN', offCoin.id)], 400, `Invalid coin_type ${offCoin.id}`],
      [[unitLine('OUNCE', offBar.id)], 400, `Invalid ounce_type ${offBar.id}`],
      [[prodLine(melted.id)], 409, `Product ${melted.code} is not available (status=MELTED)`],
      [[prodLine(inactiveStatus.id)], 409, `Product ${inactiveStatus.code} is not available (status=INACTIVE)`],
      // a coin line's own id key names a coin: a product id there is a missing coin
      [[{ item_kind: 'COIN', product_id: p.id }], 400, 'COIN line requires coin_type_id'],
    ];
    for (const [lines, status, want] of cases) await refused(cart(lines), status, want);
  });

  it('discount: below 0 and above the cap (the text prints the value as sent, the cap at column scale)', async () => {
    const c = await coin();
    await refused(cart([unitLine('COIN', c.id)], { discount_percent: -1 }), 422, 'discount_percent must be >= 0');
    await refused(cart([unitLine('COIN', c.id)], { discount_percent: 15 }), 422, 'Discount 15% exceeds the maximum allowed 10.00%');
    await refused(cart([unitLine('COIN', c.id)], { discount_percent: '15.50' }), 422, 'Discount 15.50% exceeds the maximum allowed 10.00%');
    expect((await post(cart([unitLine('COIN', c.id)], { discount_percent: 10 }))).statusCode).toBe(201);
    expect((await post(cart([unitLine('COIN', c.id)], { discount_percent: '-0' }))).statusCode).toBe(201);
  });

  it('a total above the column → 422, nothing written (R15)', async () => {
    const p = await piece({ onHandQty: 2_000_000_000 });
    await refused(cart([prodLine(p.id, 2_000_000_000)]), 422, 'Order total 1500000000000.00 is above 9999999999.99.');
  });

  it('a subtotal under the limit whose total with VAT is over it → 422 naming the total, nothing written', async () => {
    const p = await piece({ onHandQty: 2_000_000_000 });
    // 750.00 × 13_000_000 = 9750000000.00, plus 11% VAT = 10822500000.00
    await refused(cart([prodLine(p.id, 13_000_000)]), 422, 'Order total 10822500000.00 is above 9999999999.99.');
  });

  it('an unknown customer on a cash sale → 404 (credit sales: orders-credit.test.ts)', async () => {
    const c = await coin();
    await refused(cart([unitLine('COIN', c.id)], { customer_id: 'ghost' }), 404, 'Customer not found');
  });
});

describe('POST /api/orders: the unit cap and the rows a cart locks', () => {
  it('a coin line and a bar line of exactly 100 sell (the cap is "more than 100")', async () => {
    const c = await coin({ onHandQty: 100 });
    const b = await bar({ onHandQty: 100 });
    expect((await post(cart([unitLine('COIN', c.id, 100)]))).statusCode).toBe(201);
    expect((await post(cart([unitLine('OUNCE', b.id, 100)]))).statusCode).toBe(201);
  });

  it('a line quantity above 2147483647 → 422 less_than_equal at the schema, nothing written', async () => {
    const p = await piece();
    const before = await books();
    const res = await post(cart([prodLine(p.id, 2_147_483_648)]));
    expect(res.statusCode).toBe(422);
    expect(issues(res)[0]).toMatchObject({ type: 'less_than_equal', loc: ['body', 'items', 0, 'quantity'], msg: 'Input should be less than or equal to 2147483647' });
    expect(await books()).toEqual(before);
  });

  it('a line that names no row of its own kind locks nothing (a stray id of another kind is no lock either)', async () => {
    const p = await piece();
    const { texts } = await countQueries(() => post(cart([{ item_kind: 'COIN', product_id: p.id }, { item_kind: 'PRODUCT' }])));
    expect(texts.filter((t) => t.includes('for no key update'))).toEqual([]);
  });
});

describe('POST /api/orders: discount places, cart size, mass assignment', () => {
  it('discount_percent 10.125 → 422 decimal_max_places; nothing written; "2.50" still checks out', async () => {
    const c = await coin();
    const before = await books();
    const res = await post(cart([unitLine('COIN', c.id)], { discount_percent: 10.125 }));
    expect(res.statusCode).toBe(422);
    expect(issues(res)[0]).toMatchObject({
      type: 'decimal_max_places', loc: ['body', 'discount_percent'], msg: 'Decimal input should have no more than 2 decimal places', ctx: { decimal_places: 2 },
    });
    expect(await books()).toEqual(before);
    const ok = await post(cart([unitLine('COIN', c.id)], { discount_percent: '2.50' }));
    expect([ok.statusCode, ok.json().discount_percent]).toEqual([201, '2.50']);
  });

  it('501 lines → 422 too_long; nothing written; 500 lines are not refused by the cap', async () => {
    const lines = (n: number) => Array.from({ length: n }, () => unitLine('COIN', 'nope'));
    const before = await books();
    const res = await post(cart(lines(501)));
    expect(res.statusCode).toBe(422);
    expect(issues(res)[0]).toMatchObject({
      type: 'too_long', loc: ['body', 'items'], msg: 'List should have at most 500 items after validation, not 501',
      ctx: { field_type: 'List', max_length: 500, actual_length: 501 },
    });
    expect(await books()).toEqual(before);
    expect(issues(await post(cart(lines(500))))[0]?.type).not.toBe('too_long'); // fails later: the coin is unknown
  });

  it('server-owned keys in the body are ignored: status, total_usd, cashier_id, order_number, items[0].final_price', async () => {
    const c = await coin();
    const res = await post(cart([{ ...unitLine('COIN', c.id), final_price: '0.01' }], {
      status: 'VOIDED', total_usd: '0.01', cashier_id: 'someone-else', order_number: 'ORD-FAKE',
    }));
    expect(res.statusCode).toBe(201);
    const o = res.json();
    expect([o.status, o.total_usd, o.cashier_id, o.order_number.startsWith('ORD-FAKE'), o.items[0].final_price]).toEqual(['PENDING', '555.00', cashierId, false, '500.00']);
    expect((await h.db.select().from(orders).where(eq(orders.id, o.id)))[0]).toMatchObject({ status: 'PENDING', totalUsd: '555.00', cashierId });
  });
});

describe('POST /api/orders: strict input', () => {
  const kinds = async () => (await coin()).id;
  it.each([
    ['"2"', '2', 'int_type'],
    ['2.5', 2.5, 'int_from_float'],
    ['true', true, 'int_type'],
  ])('quantity %s → 422 %s', async (_t, quantity, type) => {
    const id = await kinds();
    const before = await books();
    const res = await post(cart([{ item_kind: 'COIN', coin_type_id: id, quantity }]));
    expect(res.statusCode).toBe(422);
    expect(issues(res)[0]).toMatchObject({ type, loc: ['body', 'items', 0, 'quantity'] });
    expect(await books()).toEqual(before);
  });

  it('a quantity past the integer column → 422; an absent quantity is 1', async () => {
    const id = await kinds();
    expect((await post(cart([{ item_kind: 'COIN', coin_type_id: id, quantity: 2_147_483_648 }]))).statusCode).toBe(422);
    const res = await post(cart([{ item_kind: 'COIN', coin_type_id: id }]));
    expect([res.statusCode, res.json().items[0].quantity]).toEqual([201, 1]);
  });

  it('payment_method CHEQUE at payment → 422 enum, the order still PENDING; a missing items → 422', async () => {
    const c = await coin();
    const { id } = (await post(cart([unitLine('COIN', c.id)]))).json();
    const res = await payReq(id, { payment_method: 'CHEQUE' });
    expect(res.statusCode).toBe(422);
    expect(issues(res)[0]).toMatchObject({ type: 'enum', loc: ['body', 'payment_method'], msg: "Input should be 'CASH', 'CARD', 'MIXED' or 'CREDIT'" });
    expect((await h.db.select().from(orders).where(eq(orders.id, id)))[0]).toMatchObject({ status: 'PENDING', paymentMethod: null });
    expect((await post({})).statusCode).toBe(422);
  });

  it('a NUL in customer_name → 422; discount null → decimal_type, "abc" → decimal_parsing', async () => {
    const c = await coin();
    const lines = [unitLine('COIN', c.id)];
    expect((await post(cart(lines, { customer_name: 'a\0b' }))).statusCode).toBe(422);
    const nul = await post(cart(lines, { discount_percent: null }));
    expect(issues(nul)[0]).toMatchObject({ type: 'decimal_type', loc: ['body', 'discount_percent'] });
    const abc = await post(cart(lines, { discount_percent: 'abc' }));
    expect(issues(abc)[0]).toMatchObject({ type: 'decimal_parsing' });
  });
});

describe('POST /api/orders: the rate', () => {
  it('reads the rate uncached: a cache warmed at 100 and a live rate of 105 inserted since → 105.00', async () => {
    await h.db.delete(goldRateOverrides);
    await h.db.delete(goldRateHistory);
    await seedRate(h.db, { rate24k: '100.00', ageMinutes: 5 });
    h.app.goldRates.invalidate();
    expect((await h.app.goldRates.get())?.rate24k).toBe('100.00');
    await seedRate(h.db, { rate24k: '105.00', ageMinutes: 0 });
    expect((await h.app.goldRates.get())?.rate24k).toBe('100.00'); // still the cached one
    const c = await coin({ markupPerGram: '0.0000', marginValue: '0.00' });
    const res = await post(cart([unitLine('COIN', c.id)]));
    expect(res.statusCode).toBe(201);
    expect(res.json().items[0]).toMatchObject({ gold_rate_at_sale: '105.00', final_price: '385.14' }); // 4 g × 105 × 0.917 (K22)
  });

  describe('a stale live rate (market closed)', () => {
    const stale = async () => {
      await h.db.delete(goldRateOverrides);
      await h.db.delete(goldRateHistory);
      const id = await seedRate(h.db, { rate24k: '100.00', ageMinutes: 180 });
      h.app.goldRates.invalidate();
      return (await h.db.select({ at: goldRateHistory.fetchedAt }).from(goldRateHistory).where(eq(goldRateHistory.id, id)))[0]!.at;
    };

    it('no ack → 409 STALE_RATE_ACK_REQUIRED and nothing written', async () => {
      const c = await coin();
      await stale();
      const before = await books();
      const res = await post(cart([unitLine('COIN', c.id)]));
      expect(res.statusCode).toBe(409);
      expect(detail(res)).toMatchObject({ code: 'STALE_RATE_ACK_REQUIRED', rate_24k: '100.00' });
      expect(await books()).toEqual(before);
    });

    it('a mismatched ack → 409 STALE_RATE_ACK_MISMATCH', async () => {
      const c = await coin();
      const at = await stale();
      const hourEarlier = new Date(Date.parse(isoformat(at)) - 3_600_000).toISOString();
      const res = await post(cart([unitLine('COIN', c.id)], { stale_rate_ack: { rate_fetched_at: hourEarlier } }));
      expect([res.statusCode, (detail(res) as { code: string }).code]).toEqual([409, 'STALE_RATE_ACK_MISMATCH']);
    });

    it('a matching ack → 201 and one ack row right after the sale rows', async () => {
      const c = await coin();
      const p = await piece();
      const at = await stale();
      const res = await post(cart([unitLine('COIN', c.id), prodLine(p.id)], { stale_rate_ack: { rate_fetched_at: isoformat(at) } }));
      expect(res.statusCode).toBe(201);
      const mine = (await ledgerRows(h.db)).filter((r) => (r.payload as { order_id?: string }).order_id === res.json().id || r.refId === res.json().id);
      expect(mine.map((r) => r.eventType)).toEqual(['SALE_COIN', 'SALE_PRODUCT', 'SALE_ON_STALE_RATE_ACK']);
      expect(mine[2]).toMatchObject({ refType: 'order', refId: res.json().id, actorUserId: cashierId });
      expect(mine[2]!.payload).toMatchObject({ context: 'ORDER', rate_24k: '100.00', rate_fetched_at: isoformat(at) });
    });
  });
});

describe('POST /api/orders: ledger, numbers, lines', () => {
  it('ledger payloads exact, in cart order, with the order id and number; the chain verifies', async () => {
    const p = await piece({ stoneValueUsd: '200.00' });
    const plain = await piece({ karat: 'K21', weightGrams: '2.000' });
    const c = await coin();
    const b = bar();
    const bb = await b;
    const res = await post(cart([prodLine(p.id, 2), unitLine('COIN', c.id, 3), unitLine('OUNCE', bb.id), prodLine(plain.id)]));
    expect(res.statusCode).toBe(201);
    const o = res.json();
    const mine = (await ledgerRows(h.db)).filter((r) => (r.payload as { order_id?: string }).order_id === o.id);
    expect(mine.map((r) => [r.eventType, r.refType, r.refId])).toEqual([
      ['SALE_PRODUCT', 'product', p.id], ['SALE_COIN', 'coin_type', c.id], ['SALE_OUNCE', 'ounce_type', bb.id], ['SALE_PRODUCT', 'product', plain.id],
    ]);
    expect(mine.every((r) => r.actorUserId === cashierId)).toBe(true);
    const ids = { order_id: o.id, order_number: o.order_number };
    expect(mine[0]!.payload).toEqual({
      product_code: p.code, karat: 'K18', weight_grams: '10.000', quantity: 2, unit_price: '950.00', line_total: '1900.00', gold_rate_at_sale: '100.00',
      stone_value: '200.00', qty_after: 3, status_after: 'AVAILABLE', ...ids,
    });
    expect(mine[1]!.payload).toEqual({ code: c.code, quantity: 3, unit_price: '500.00', line_total: '1500.00', gold_rate_at_sale: '100.00', qty_after: 7, ...ids });
    expect(mine[2]!.payload).toEqual({ code: bb.code, quantity: 1, unit_price: '500.00', line_total: '500.00', gold_rate_at_sale: '100.00', qty_after: 9, ...ids });
    // R20: a product without stones prints 0.00 (Python 0)
    expect(mine[3]!.payload).toMatchObject({ stone_value: '0.00', unit_price: '175.00', weight_grams: '2.000', karat: 'K21' });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('line_no runs 1…n in cart order and the response lists the lines in that order', async () => {
    const a = await piece();
    const c = await coin();
    const z = await piece();
    const res = await post(cart([prodLine(z.id), unitLine('COIN', c.id), prodLine(a.id)]));
    expect(res.json().items.map((i: { product_code: string }) => i.product_code)).toEqual([z.code, c.code, a.code]);
    const lines = await h.db.select().from(orderItems).where(eq(orderItems.orderId, res.json().id)).orderBy(orderItems.lineNo);
    expect(lines.map((l) => l.lineNo)).toEqual([1, 2, 3]);
  });

  it('the number carries the Beirut day of created_at, and the day counter sits at its sequence', async () => {
    const c = await coin();
    const res = await post(cart([unitLine('COIN', c.id)]));
    const [row] = await h.db.select().from(orders).where(eq(orders.id, res.json().id));
    const ymd = beirutDate(row!.createdAt).replaceAll('-', '');
    const [seq] = await h.db.select().from(glEntrySequence).where(eq(glEntrySequence.dayKey, `ORD${ymd}`));
    expect(row!.orderNumber).toBe(`ORD-${ymd}-${String(seq!.lastSeq).padStart(3, '0')}`);
    const next = await post(cart([unitLine('COIN', c.id)]));
    expect(next.json().order_number).toBe(`ORD-${ymd}-${String(seq!.lastSeq + 1).padStart(3, '0')}`);
  });
});

describe('lockStockRows', () => {
  it('one statement per table, products then coin types then bars, ids de-duplicated and sorted in the statement, FOR NO KEY UPDATE', async () => {
    const [p1, p2] = [await piece(), await piece()];
    const c = await coin();
    const b = await bar();
    const { result, texts } = await countQueries(() =>
      h.db.transaction((tx) => lockStockRows(tx, { products: [p2.id, p1.id, p2.id], coins: [c.id, c.id], ounces: [b.id, 'ghost'] })),
    );
    const selects = texts.filter((t) => t.startsWith('select'));
    expect(selects).toHaveLength(3);
    expect(selects.map((t) => /from "(\w+)"/.exec(t)![1])).toEqual(['products', 'coin_types', 'ounce_types']);
    for (const t of selects) expect(t).toMatch(/order by "\w+"\."id" for no key update$/);
    expect([...result.products.keys()].sort()).toEqual([p1.id, p2.id].sort());
    expect([...result.coins.keys()]).toEqual([c.id]);
    expect([...result.ounces.keys()]).toEqual([b.id]); // 'ghost' is simply absent
  });

  it('no ids → no statements', async () => {
    const { texts } = await countQueries(() => h.db.transaction((tx) => lockStockRows(tx, { products: [], coins: [], ounces: [] })));
    expect(texts.filter((t) => t.startsWith('select'))).toEqual([]);
  });

  it('the lock is NO KEY UPDATE: an order line pointing at each held row still inserts (FOR UPDATE would time out)', async () => {
    const p = await piece();
    const c = await coin();
    const b = await bar();
    const o = await addOrder(h.db);
    await h.db.transaction(async (tx) => {
      await lockStockRows(tx, { products: [p.id], coins: [c.id], ounces: [b.id] });
      await childInsert(h.url, orderLineSql('product_id'), [newId(), o.id, 'PRODUCT', p.id]);
      await childInsert(h.url, orderLineSql('coin_type_id'), [newId(), o.id, 'COIN', c.id]);
      await childInsert(h.url, orderLineSql('ounce_type_id'), [newId(), o.id, 'OUNCE', b.id]);
    });
  });
});
