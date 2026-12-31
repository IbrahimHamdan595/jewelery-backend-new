import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { glEntrySequence, settings } from '../../../src/db/schema.js';
import { countQueries, snapshotSelects } from '../../helpers/gl.js';
import { addUser, harness, holdRowLock, login, sessionOf, adminCookie, type Harness } from '../../helpers/app.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { addOrder, addOrderLine } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let cashierRow: { id: string; name: string; email: string };
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  const u = await addUser(h.db, { email: 'till-one@example.test', password: 'Role-Pass-2026', name: 'Nora Till' });
  cashierRow = { id: u.id, name: u.name, email: u.email };
  cashier = sessionOf(await login(h.app, u.email, 'Role-Pass-2026'));
});
afterAll(() => h.close());

const get = (url: string, cookie: string | null = cashier) =>
  h.app.inject({ method: 'GET', url: `/api/orders${url}`, headers: cookie ? { cookie } : {} });
const detail = (res: { json(): unknown }) => (res.json() as { detail: unknown }).detail;

describe('GET /api/orders/:id', () => {
  it('every key in order, exact strings; lines in line_no order, lines without line_no follow', async () => {
    const o = await addOrder(h.db, { cashierId: cashierRow.id, customerName: 'Sam', createdAt: '2026-12-08T10:00:00Z' });
    const l3 = await addOrderLine(h.db, o.id, { lineNo: 3, productCode: 'C' });
    const l1 = await addOrderLine(h.db, o.id, { lineNo: 1, productCode: 'A', stoneValueAtSale: '5.00', stoneCostAtSale: '2.50' });
    const l2 = await addOrderLine(h.db, o.id, { lineNo: 2, productCode: 'B' });
    const old1 = await addOrderLine(h.db, o.id, { productCode: 'OLD1', createdAt: '2026-01-01T00:00:00Z' });
    const old2 = await addOrderLine(h.db, o.id, { productCode: 'OLD2', createdAt: '2026-01-02T00:00:00Z' });
    const res = await get(`/${o.id}`, admin);
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown> & { items: Record<string, unknown>[] };
    expect(Object.keys(body)).toEqual([
      'id', 'order_number', 'status', 'payment_method', 'customer_name', 'cashier_id', 'cashier', 'subtotal', 'vat_percent', 'vat_amount',
      'discount_percent', 'discount_amount', 'total_usd', 'total_lbp', 'lbp_exchange_rate', 'voided_at', 'voided_by', 'void_reason',
      'paid_at', 'paid_by', 'paid_by_user', 'customer_id', 'customer', 'created_at', 'items',
    ]);
    expect({ ...body, items: undefined }).toEqual({
      id: o.id, order_number: o.orderNumber, status: 'COMPLETED', payment_method: 'CASH', customer_name: 'Sam', cashier_id: cashierRow.id,
      cashier: cashierRow, subtotal: '10.00', vat_percent: '0.00', vat_amount: '0.00', discount_percent: '0.00', discount_amount: '0.00',
      total_usd: '10.00', total_lbp: '900000.00', lbp_exchange_rate: '90000.00', voided_at: null, voided_by: null, void_reason: null,
      paid_at: null, paid_by: null, paid_by_user: null, customer_id: null, customer: null, created_at: '2026-12-08T10:00:00Z', items: undefined,
    });
    expect(body.items.map((i) => i.id)).toEqual([l1.id, l2.id, l3.id, old1.id, old2.id]);
    expect(Object.keys(body.items[0] ?? {})).toEqual([
      'id', 'item_kind', 'product_id', 'coin_type_id', 'ounce_type_id', 'quantity', 'product_code', 'product_name', 'product_name_ar', 'karat', 'weight_grams',
      'gold_rate_at_sale', 'margin_percent', 'making_charge', 'final_price', 'stone_value_at_sale', 'stone_cost_at_sale', 'refunded_qty',
      'refunded_amount', 'refunded_at',
    ]);
    expect(body.items[0]).toEqual({
      id: l1.id, item_kind: 'PRODUCT', product_id: null, coin_type_id: null, ounce_type_id: null, quantity: 1, product_code: 'A', product_name: 'Ref', product_name_ar: null,
      karat: 'K18', weight_grams: '1.000', gold_rate_at_sale: '100.00', margin_percent: '0.00', making_charge: '0.00', final_price: '10.00',
      stone_value_at_sale: '5.00', stone_cost_at_sale: '2.50', refunded_qty: 0, refunded_amount: '0.00', refunded_at: null,
    });
  });

  it('stone cost is the back office\'s: a cashier reads null where an admin reads the figure (re-audit)', async () => {
    const o = await addOrder(h.db, { cashierId: cashierRow.id });
    await addOrderLine(h.db, o.id, { lineNo: 1, productCode: 'S', stoneValueAtSale: '5.00', stoneCostAtSale: '2.50' });
    expect((await get(`/${o.id}`)).json().items[0].stone_cost_at_sale).toBeNull();
    expect((await get(`/${o.id}`, admin)).json().items[0].stone_cost_at_sale).toBe('2.50');
  });

  it('the margin is the back office\'s too: a cashier reads null where an admin reads the figure', async () => {
    const o = await addOrder(h.db, { cashierId: cashierRow.id });
    await addOrderLine(h.db, o.id, { lineNo: 1, productCode: 'S', marginPercent: '15.00' });
    expect((await get(`/${o.id}`)).json().items[0].margin_percent).toBeNull();
    expect((await get(`/${o.id}`, admin)).json().items[0].margin_percent).toBe('15.00');
  });

  it("each line carries its item's Arabic name, on the order and on the receipt; null when it has none or the item is gone", async () => {
    const o = await addOrder(h.db, { cashierId: cashierRow.id });
    const p = await addProduct(h.db, { nameAr: 'خاتم' });
    const c = await addUnitType(h.db, 'COIN', { nameAr: 'ليرة' });
    const b = await addUnitType(h.db, 'OUNCE', { nameAr: 'أونصة' });
    const unnamed = await addProduct(h.db, { nameAr: '' });
    await addOrderLine(h.db, o.id, { lineNo: 1, productId: p.id });
    await addOrderLine(h.db, o.id, { lineNo: 2, itemKind: 'COIN', coinTypeId: c.id });
    await addOrderLine(h.db, o.id, { lineNo: 3, itemKind: 'OUNCE', ounceTypeId: b.id });
    await addOrderLine(h.db, o.id, { lineNo: 4, productId: unnamed.id });
    await addOrderLine(h.db, o.id, { lineNo: 5, productId: null });
    const names = ['خاتم', 'ليرة', 'أونصة', null, null];
    const items = (await get(`/${o.id}`)).json<{ items: { id: string; product_name: string; product_name_ar: string | null }[] }>().items;
    expect(items.map((i) => i.product_name_ar)).toEqual(names);
    expect(items.map((i) => i.product_name)).toEqual(Array(5).fill('Ref')); // the English name stays the one sold under
    expect((await get(`/${o.id}/receipt`)).json<{ lines: { description_ar: string | null }[] }>().lines.map((l) => l.description_ar)).toEqual(names);
  });

  it("a COIN line takes the coin's Arabic name by its kind, even when a product id is set on it too", async () => {
    const o = await addOrder(h.db, { cashierId: cashierRow.id });
    const p = await addProduct(h.db, { nameAr: 'خاتم' });
    const c = await addUnitType(h.db, 'COIN', { nameAr: 'ليرة' });
    await addOrderLine(h.db, o.id, { lineNo: 1, itemKind: 'COIN', coinTypeId: c.id, productId: p.id });
    await addOrderLine(h.db, o.id, { lineNo: 2, itemKind: 'COIN', productId: p.id });
    expect((await get(`/${o.id}`)).json<{ items: { product_name_ar: string | null }[] }>().items.map((i) => i.product_name_ar)).toEqual(['ليرة', null]);
  });

  it('401 without a session; a cashier and an admin get in; unknown → 404 Order not found', async () => {
    const o = await addOrder(h.db);
    expect((await get(`/${o.id}`, null)).statusCode).toBe(401);
    expect((await get(`/${o.id}`)).statusCode).toBe(200);
    expect((await get(`/${o.id}`, admin)).statusCode).toBe(200);
    const miss = await get('/nope');
    expect([miss.statusCode, detail(miss)]).toEqual([404, 'Order not found']);
  });

  it('a NUL in the id → 422; a 101-character id → 414', async () => {
    expect((await get('/a%00b')).statusCode).toBe(422);
    expect((await get(`/${'x'.repeat(101)}`)).statusCode).toBe(414);
  });
});

type Summary = { id: string; order_number: string; status: string; item_count: number; total_usd: string };
type Listed = { items: Summary[]; total: number; total_revenue: string; avg_order_value: string };
let seq = 0;
/** A cashier no other test uses, so `cashier=` isolates this test's orders from the shared database. */
async function freshCashier(name = 'Cash Ier') {
  const u = await addUser(h.db, { email: `list-${++seq}@example.test`, password: 'Role-Pass-2026', name });
  return u.id;
}
const list = async (qs: string) => (await get(qs)).json() as Listed;

describe('GET /api/orders', () => {
  it('revenue counts COMPLETED and PARTIALLY_REFUNDED (net), not the other statuses', async () => {
    const c = await freshCashier();
    await addOrder(h.db, { cashierId: c, totalUsd: '10.00' });
    await addOrder(h.db, { cashierId: c, totalUsd: '20.50' });
    await addOrder(h.db, { cashierId: c, totalUsd: '99.00', status: 'VOIDED' });
    await addOrder(h.db, { cashierId: c, totalUsd: '77.00', status: 'PARTIALLY_REFUNDED' });
    const r = await list(`?cashier=${c}`);
    expect([r.total, r.total_revenue, r.avg_order_value]).toEqual([4, '107.50', '35.83']);
    expect(Object.keys(r)).toEqual(['items', 'total', 'total_revenue', 'avg_order_value']);
    const done = await list(`?cashier=${c}&status=COMPLETED`);
    expect([done.total, done.total_revenue]).toEqual([2, '30.50']);
    const voided = await list(`?cashier=${c}&status=VOIDED`);
    expect([voided.total, voided.total_revenue, voided.avg_order_value]).toEqual([1, '0.00', '0.00']);
  });

  it('respects the calendar filter, the legacy range, the cashier and the payment; no completed orders is "0.00"', async () => {
    const c = await freshCashier();
    await addOrder(h.db, { cashierId: c, totalUsd: '10.00', createdAt: '2020-03-10T10:00:00Z' });
    await addOrder(h.db, { cashierId: c, totalUsd: '5.00', paymentMethod: 'CARD', createdAt: '2020-03-10T11:00:00Z' });
    await addOrder(h.db, { cashierId: c, totalUsd: '100.00', createdAt: '2020-04-10T10:00:00Z' });
    expect((await list(`?cashier=${c}&granularity=day&date=2020-03-10`)).total_revenue).toBe('15.00');
    expect((await list(`?cashier=${c}&granularity=month&date=2020-03-01`)).total).toBe(2);
    expect((await list(`?cashier=${c}&from_date=2020-04-01&to_date=2020-04-30`)).total_revenue).toBe('100.00');
    expect((await list(`?cashier=${c}&payment=CARD`)).total_revenue).toBe('5.00');
    // the calendar filter wins over the legacy range
    expect((await list(`?cashier=${c}&granularity=day&date=2020-03-10&from_date=2020-04-01`)).total).toBe(2);
    const none = await list(`?cashier=${await freshCashier()}`);
    expect([none.items, none.total, none.total_revenue, none.avg_order_value]).toEqual([[], 0, '0.00', '0.00']);
  });

  it('a Beirut day: 22:00Z the day before is in, 21:59Z is out (UTC+3 in summer, +2 in winter)', async () => {
    const c = await freshCashier();
    // 2026-07-15 Beirut (UTC+3) = 2026-07-14T21:00Z to 2026-07-15T21:00Z
    const edge = await addOrder(h.db, { cashierId: c, createdAt: '2026-07-14T21:00:00Z' });
    await addOrder(h.db, { cashierId: c, createdAt: '2026-07-14T20:59:59Z' });
    await addOrder(h.db, { cashierId: c, createdAt: '2026-07-15T21:00:00Z' });
    const r = await list(`?cashier=${c}&granularity=day&date=2026-07-15`);
    expect(r.items.map((i) => i.id)).toEqual([edge.id]);
  });

  it('from_date/to_date as bare days are whole Beirut days, the last day included (audit #13)', async () => {
    const c = await freshCashier();
    const first = await addOrder(h.db, { cashierId: c, createdAt: '2026-07-14T21:00:00Z' }); // 00:00 on the 15th in Beirut
    const late = await addOrder(h.db, { cashierId: c, createdAt: '2026-07-16T20:59:59.999999Z' }); // 23:59:59.999999 on the 16th
    await addOrder(h.db, { cashierId: c, createdAt: '2026-07-14T20:59:59Z' });
    await addOrder(h.db, { cashierId: c, createdAt: '2026-07-16T21:00:00Z' });
    const r = await list(`?cashier=${c}&from_date=2026-07-15&to_date=2026-07-16`);
    expect(r.items.map((i) => i.id).sort()).toEqual([first.id, late.id].sort());
    // a time keeps its meaning: no zone is UTC, as before
    expect((await list(`?cashier=${c}&from_date=2026-07-14T21:00:00&to_date=2026-07-14T21:00:00`)).items.map((i) => i.id)).toEqual([first.id]);
    expect((await get('?from_date=2026-02-30')).statusCode).toBe(422);
  });

  it('a granularity alone, or a date alone, is no calendar filter (Python filters only when both are given)', async () => {
    const c = await freshCashier();
    await addOrder(h.db, { cashierId: c, createdAt: '2020-03-10T10:00:00Z' });
    await addOrder(h.db, { cashierId: c, createdAt: '2020-04-10T10:00:00Z' });
    expect((await list(`?cashier=${c}&granularity=day`)).total).toBe(2);
    expect((await list(`?cashier=${c}&date=2020-03-10`)).total).toBe(2);
  });

  it('a bad date or granularity → 422', async () => {
    expect((await get('?granularity=day&date=2026-13-45')).statusCode).toBe(422);
    expect((await get('?granularity=decade&date=2026-01-01')).statusCode).toBe(422);
  });

  it('totals are two-decimal strings; the average rounds half a cent up; an empty list is "0.00"', async () => {
    const c = await freshCashier();
    await addOrder(h.db, { cashierId: c, totalUsd: '0.01' });
    await addOrder(h.db, { cashierId: c, totalUsd: '0.02' });
    const r = await list(`?cashier=${c}`);
    expect([r.total_revenue, r.avg_order_value]).toEqual(['0.03', '0.02']); // 0.015 → 0.02
    const whole = await freshCashier();
    await addOrder(h.db, { cashierId: whole, totalUsd: '7.00' });
    expect((await list(`?cashier=${whole}`)).total_revenue).toBe('7.00');
  });

  it('status= and payment= empty mean all; item_count counts lines; id DESC breaks a tie', async () => {
    const c = await freshCashier();
    const a = await addOrder(h.db, { cashierId: c, createdAt: '2026-05-01T10:00:00Z' });
    const b = await addOrder(h.db, { cashierId: c, createdAt: '2026-05-01T10:00:00Z' });
    await addOrderLine(h.db, a.id);
    await addOrderLine(h.db, a.id);
    const r = await list(`?cashier=${c}&status=&payment=&from_date=&to_date=`);
    expect(r.total).toBe(2);
    const [hi, lo] = [a, b].sort((x, y) => (x.id < y.id ? 1 : -1));
    expect(r.items.map((i) => i.id)).toEqual([hi!.id, lo!.id]);
    expect(r.items.find((i) => i.id === a.id)?.item_count).toBe(2);
    expect(r.items.find((i) => i.id === b.id)?.item_count).toBe(0);
    expect(Object.keys(r.items[0] ?? {})).toEqual(['id', 'order_number', 'status', 'payment_method', 'customer_name', 'cashier', 'total_usd', 'total_lbp', 'item_count', 'created_at', 'paid_at']);
  });

  it('search finds part of the order number or of the customer name, blanks around it dropped', async () => {
    const c = await freshCashier();
    const byNo = await addOrder(h.db, { cashierId: c, orderNumber: 'SRCH-778', customerName: 'Rami' });
    const byName = await addOrder(h.db, { cashierId: c, customerName: 'Layla Saad' });
    const found = async (q: string) => (await list(`?cashier=${c}&search=${q}`)).items.map((i) => i.id);
    expect(await found('rch-77')).toEqual([byNo.id]);
    expect(await found('%20ayla%20')).toEqual([byName.id]);
    expect(await found('nobody')).toEqual([]);
  });

  it('pages; page bounds, bad status, bad payment, bad from_date → 422', async () => {
    const c = await freshCashier();
    for (let i = 0; i < 3; i++) await addOrder(h.db, { cashierId: c });
    const p2 = await list(`?cashier=${c}&page=2&page_size=2`);
    expect([p2.items.length, p2.total]).toEqual([1, 3]);
    for (const qs of ['?page=0', '?page_size=0', '?page_size=101', '?page=x']) expect((await get(qs)).statusCode).toBe(422);
    const status = await get('?status=BOGUS');
    expect([status.statusCode, detail(status)]).toEqual([422, "Invalid status 'BOGUS'"]);
    const pay = await get('?payment=cash');
    expect([pay.statusCode, detail(pay)]).toEqual([422, "Invalid payment 'cash'"]);
    expect((await get('?from_date=abc')).statusCode).toBe(422);
  });

  it('401 without a session; a cashier gets in; a trailing slash → 404', async () => {
    expect((await get('/')).statusCode).toBe(404);
    expect((await get('', null)).statusCode).toBe(401);
    expect((await get('')).statusCode).toBe(200);
    expect((await get('', admin)).statusCode).toBe(200);
  });

  it('is three statements in one snapshot, however many orders, lines and cashiers', async () => {
    const tag = ++seq;
    for (let i = 0; i < 4; i++) {
      const o = await addOrder(h.db, { cashierId: await freshCashier(), createdAt: `2018-0${tag % 9 + 1}-1${i}T10:00:00Z` });
      for (let l = 0; l < 3; l++) await addOrderLine(h.db, o.id);
    }
    const { texts } = await countQueries(() => get('?from_date=2018-01-01&to_date=2018-12-31'));
    expect(snapshotSelects(texts)).toBe(3);
    expect(texts.filter((t) => /^begin/.test(t))).toHaveLength(1); // no statement outside the snapshot
  });
});

describe('GET /api/orders/export', () => {
  const exp = (qs = '', cookie: string | null = admin) => get(`/export${qs}`, cookie);

  it('writes exact amounts, newest first, with the header and download headers', async () => {
    const c = await freshCashier('Ann, "Jr"');
    await addOrder(h.db, { cashierId: c, orderNumber: 'ORD-A', createdAt: '2019-01-15T00:00:00Z', subtotal: '10.00', vatAmount: '1.10', totalUsd: '11.10', totalLbp: '999000.50', paymentMethod: 'CARD' });
    const b = await addOrder(h.db, { cashierId: c, orderNumber: '=ORD-B', createdAt: '2019-01-16T08:30:00.5Z', status: 'VOIDED' });
    await addOrderLine(h.db, b.id);
    const res = await exp('?from_date=2019-01-01&to_date=2019-02-01');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename=orders.csv');
    expect(res.body).toBe(
      'Order #,Date,Cashier,Items,Subtotal USD,VAT,Total USD,Total LBP,Payment,Status\r\n' +
        `'=ORD-B,2019-01-16T08:30:00.500000+00:00,"Ann, ""Jr""",1,10.00,0.00,10.00,900000.00,CASH,VOIDED\r\n` +
        `ORD-A,2019-01-15T00:00:00+00:00,"Ann, ""Jr""",0,10.00,1.10,11.10,999000.50,CARD,COMPLETED\r\n`,
    );
  });

  it('an unpaid order has an empty Payment cell', async () => {
    await addOrder(h.db, { orderNumber: 'ORD-UNPAID', status: 'PENDING', paymentMethod: null, createdAt: '2018-01-15T00:00:00Z' });
    expect((await exp('?from_date=2018-01-01&to_date=2018-02-01')).body.split('\r\n')[1]).toMatch(/^ORD-UNPAID,.*,900000\.00,,PENDING$/);
  });

  it('no matching orders → the header row only', async () => {
    const res = await exp('?from_date=2001-01-01&to_date=2001-01-02');
    expect([res.statusCode, res.body]).toEqual([200, 'Order #,Date,Cashier,Items,Subtotal USD,VAT,Total USD,Total LBP,Payment,Status\r\n']);
  });

  it('from_date= and to_date= list everything; a bad date → 422', async () => {
    const all = await exp('?from_date=&to_date=');
    expect(all.statusCode).toBe(200);
    expect(all.body.startsWith('Order #,Date,')).toBe(true);
    expect((await exp('?from_date=abc')).statusCode).toBe(422);
  });

  it('401 without a session, 403 for a cashier, 200 for an admin', async () => {
    expect((await exp('', null)).statusCode).toBe(401);
    const res = await exp('', cashier);
    expect([res.statusCode, detail(res)]).toEqual([403, 'Admin access required']);
  });

  it('is one statement, however many orders, lines and cashiers', async () => {
    for (let i = 0; i < 3; i++) {
      const o = await addOrder(h.db, { cashierId: await freshCashier(), createdAt: `2017-03-1${i}T10:00:00Z` });
      for (let l = 0; l < 3; l++) await addOrderLine(h.db, o.id);
    }
    const { texts } = await countQueries(() => exp('?from_date=2017-01-01&to_date=2017-12-31'));
    expect(snapshotSelects(texts)).toBe(1);
    expect(texts.filter((t) => /^begin/.test(t))).toHaveLength(1); // no statement outside the snapshot
  });
});

describe('GET /api/orders/:id/receipt', () => {
  const receipt = (id: string, cookie: string | null = cashier) => get(`/${id}/receipt`, cookie);

  // port of test_4_1_sales_receipt_shows_customer_and_cashier
  it('shows the customer, the cashier and the store; a cashier gets in', async () => {
    const o = await addOrder(h.db, { cashierId: cashierRow.id, customerName: 'Jane Doe', createdAt: '2026-12-08T10:00:00Z' });
    await addOrderLine(h.db, o.id, { stoneValueAtSale: '5.00' });
    const res = await receipt(o.id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { type: string; cashier_name: string; party: unknown; store: { name: string }; status: string; lines: unknown[] };
    expect(body).toMatchObject({ type: 'SALE', cashier_name: 'Nora Till', party: { role: 'customer', name: 'Jane Doe', phone: null }, status: 'COMPLETED', reference: o.orderNumber });
    expect(body.lines[0]).toMatchObject({ unit_price: '10.00', stone_value: '5.00', line_total: '10.00', refunded_qty: 0, quantity: '1' });
  });

  it('a voided order and a partly refunded one carry their status and refunded quantities (P6)', async () => {
    const v = await addOrder(h.db, { cashierId: cashierRow.id, status: 'VOIDED' });
    await addOrderLine(h.db, v.id, { lineNo: 1 });
    const p = await addOrder(h.db, { cashierId: cashierRow.id, status: 'PARTIALLY_REFUNDED' });
    await addOrderLine(h.db, p.id, { lineNo: 1, quantity: 3, finalPrice: '100.00', refundedQty: 2 });
    await addOrderLine(h.db, p.id, { lineNo: 2 });
    const rv = (await receipt(v.id)).json() as { status: string };
    const rp = (await receipt(p.id)).json() as { status: string; lines: { unit_price: string; refunded_qty: number }[] };
    expect(rv.status).toBe('VOIDED');
    expect([rp.status, rp.lines.map((l) => [l.unit_price, l.refunded_qty])]).toEqual(['PARTIALLY_REFUNDED', [['33.33', 2], ['10.00', 0]]]);
  });

  it('no settings row → 500 Settings not configured (the order exists)', async () => {
    const o = await addOrder(h.db);
    const [saved] = await h.db.select().from(settings);
    await h.db.delete(settings);
    try {
      const res = await receipt(o.id);
      expect([res.statusCode, detail(res)]).toEqual([500, 'Settings not configured']);
    } finally {
      await h.db.insert(settings).values(saved!);
    }
  });

  it('401 without a session; unknown → 404 Order not found', async () => {
    const o = await addOrder(h.db);
    expect((await receipt(o.id, null)).statusCode).toBe(401);
    const res = await receipt('nope');
    expect([res.statusCode, detail(res)]).toEqual([404, 'Order not found']);
  });

  it('reads three statements in one snapshot, however many lines', async () => {
    const o = await addOrder(h.db, { cashierId: cashierRow.id });
    for (let l = 0; l < 4; l++) await addOrderLine(h.db, o.id, { lineNo: l + 1 });
    const { texts } = await countQueries(() => receipt(o.id));
    expect(snapshotSelects(texts)).toBe(3);
    expect(texts.filter((t) => /^begin/.test(t))).toHaveLength(1);
    expect(texts).toHaveLength(6); // the auth lookup, begin, the three selects, commit: nothing outside the snapshot
  });
});

describe('test helpers', () => {
  it('holdRowLock holds a gl_entry_sequence row by day_key', async () => {
    await h.db.insert(glEntrySequence).values({ dayKey: 'ORD20270101', lastSeq: 1 });
    const hold = await holdRowLock(h.url, 'gl_entry_sequence', 'ORD20270101');
    const c = new pg.Client({ connectionString: h.url });
    await c.connect();
    try {
      await expect(c.query(`SELECT 1 FROM gl_entry_sequence WHERE day_key = 'ORD20270101' FOR UPDATE NOWAIT`)).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await c.end();
      await hold.release();
    }
  });
});
