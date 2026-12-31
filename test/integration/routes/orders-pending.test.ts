import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { customers, goldRateHistory, goldRateOverrides, orders, products, settings } from '../../../src/db/schema.js';
import { adminCookie, cashierCookie, harness, ledgerRows, roleCookie, type Harness } from '../../helpers/app.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { postOrder } from '../../helpers/orders.js';

let h: Harness;
let admin: string;
let cashier: string;
let sales: string;
let sales2: string;
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  sales = await roleCookie(h.app, h.db, 'SALES');
  sales2 = await roleCookie(h.app, h.db, 'SALES');
}, 30_000);
afterAll(() => h.close());

beforeEach(async () => {
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
  await h.db.update(settings).set({ vatPercent: '0', maxDiscountPercent: '10', accountingAutoPostEnabled: false }).where(eq(settings.id, 'singleton'));
});

type Body = Record<string, unknown>;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, cookie: string, payload?: Body) =>
  h.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const piece = () => addProduct(h.db, { weightGrams: '10.000', onHandQty: 5 });
const line = (id: string, quantity = 1) => ({ item_kind: 'PRODUCT', product_id: id, quantity });
const stock = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!.onHandQty;
const phone = () => `+961 ${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
const refusal = (res: { statusCode: number; json(): unknown }) => [res.statusCode, (res.json() as { detail: unknown }).detail];
async function create(cookie: string, body: Body = {}): Promise<{ id: string; productId: string }> {
  const p = await piece();
  const res = await postOrder(h.app, cookie, { items: [line(p.id)], ...body });
  expect(res.statusCode, res.body).toBe(201);
  return { id: res.json<{ id: string }>().id, productId: p.id };
}

describe('pending orders', () => {
  it('a new order is PENDING, takes the stock and has no payment yet', async () => {
    const p = await piece();
    const res = await postOrder(h.app, cashier, { items: [line(p.id, 2)] });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'PENDING', payment_method: null, paid_at: null, paid_by: null, paid_by_user: null });
    expect(await stock(p.id)).toBe(3);
  });

  it('the cashier pays: COMPLETED, payer stamped, ORDER_PAID written; a second pay is 409', async () => {
    const { id } = await create(cashier);
    const res = await call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CARD' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: 'COMPLETED', payment_method: 'CARD' });
    expect(res.json<{ paid_at: string | null }>().paid_at).not.toBeNull();
    expect((await ledgerRows(h.db, INVENTORY_EVENT.ORDER_PAID)).some((r) => r.refId === id)).toBe(true);
    const again = await call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CASH' });
    expect(refusal(again)).toEqual([409, 'Only pending orders can be paid (this one is COMPLETED)']);
  });

  it('ORDER_PAID is about the order: its number, the method, the total, who created it', async () => {
    const { id } = await create(cashier);
    await call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CARD' });
    const [o] = await h.db.select().from(orders).where(eq(orders.id, id));
    const paid = (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_PAID)).find((r) => r.refId === id)!;
    expect(paid.refType).toBe('order');
    expect(paid.payload).toEqual({ order_number: o!.orderNumber, payment_method: 'CARD', total_usd: '750.00', created_by: o!.cashierId });
  });

  it('paying needs a known customer (404) and a settings row (500); the order stays PENDING', async () => {
    const { id } = await create(cashier);
    const pay = (body: Body = {}) => call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CASH', ...body });
    expect(refusal(await pay({ customer_id: newId() }))).toEqual([404, 'Customer not found']);
    const [saved] = await h.db.select().from(settings);
    await h.db.delete(settings);
    try {
      expect(refusal(await pay())).toEqual([500, 'Settings not configured']);
    } finally {
      await h.db.insert(settings).values(saved!);
    }
    expect((await h.db.select().from(orders).where(eq(orders.id, id)))[0]!.status).toBe('PENDING');
  });

  it('held_qty: products, coins and bars say how many pieces unpaid orders hold; 0 once the order is paid', async () => {
    const p = await addProduct(h.db, { weightGrams: '10.000', onHandQty: 1 });
    const idle = await piece();
    const c = await addUnitType(h.db, 'COIN', { onHandQty: 3 });
    const b = await addUnitType(h.db, 'OUNCE', { onHandQty: 1 });
    const stockOf = async (base: string, id: string) => {
      const one = (await call('GET', `${base}/${id}`, admin)).json();
      const listed = (await call('GET', `${base}?page_size=100`, admin)).json<{ items: { id: string; on_hand_qty: number; held_qty: number }[] }>().items.find((i) => i.id === id)!;
      expect([listed.on_hand_qty, listed.held_qty]).toEqual([one.on_hand_qty, one.held_qty]);
      return [one.on_hand_qty, one.held_qty];
    };
    const all = async () => [await stockOf('/api/products', p.id), await stockOf('/api/products', idle.id), await stockOf('/api/coins', c.id), await stockOf('/api/ounces', b.id)];
    expect(await all()).toEqual([[1, 0], [5, 0], [3, 0], [1, 0]]);
    const res = await postOrder(h.app, cashier, {
      items: [line(p.id), { item_kind: 'COIN', coin_type_id: c.id, quantity: 2 }, { item_kind: 'OUNCE', ounce_type_id: b.id }],
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(await all()).toEqual([[0, 1], [5, 0], [1, 2], [0, 1]]);
    await call('POST', `/api/orders/${res.json<{ id: string }>().id}/pay`, cashier, { payment_method: 'CASH' });
    expect(await all()).toEqual([[0, 0], [5, 0], [1, 0], [0, 0]]);
  });

  it('the receipt is 409 until the order is paid, and for a cancelled one', async () => {
    const { id } = await create(cashier);
    const unpaid = [409, 'This order has not been paid; there is no receipt to print'];
    const gone = await create(cashier);
    await call('POST', `/api/orders/${gone.id}/cancel`, cashier, { reason: 'left' });
    expect(refusal(await call('GET', `/api/orders/${gone.id}/receipt`, cashier))).toEqual(unpaid);
    expect(refusal(await call('GET', `/api/orders/${id}/receipt`, cashier))).toEqual(unpaid);
    await call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CASH' });
    expect((await call('GET', `/api/orders/${id}/receipt`, cashier)).statusCode).toBe(200);
  });

  it('cancel needs a reason, restores the stock, and only works on a pending order', async () => {
    const { id, productId } = await create(cashier);
    expect(await stock(productId)).toBe(4);
    expect(refusal(await call('POST', `/api/orders/${id}/cancel`, cashier, { reason: '   ' }))).toEqual([422, 'A cancellation reason is required']);
    const res = await call('POST', `/api/orders/${id}/cancel`, cashier, { reason: 'customer left' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: 'CANCELLED' });
    expect(await stock(productId)).toBe(5);
    const order_number = res.json<{ order_number: string }>().order_number;
    const events = (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_CANCEL)).filter((r) => [id, productId].includes(r.refId));
    expect(events.map((r) => [r.refType, r.refId, r.payload])).toEqual([
      ['order', id, { order_number, reason: 'customer left', items_returned: 1 }],
      ['product', productId, expect.objectContaining({ quantity_returned: 1, qty_after: 5, cancelled_order_id: id, cancelled_order_number: order_number })],
    ]);
    expect(refusal(await call('POST', `/api/orders/${id}/cancel`, cashier, { reason: 'again' }))).toEqual([409, 'Only pending orders can be cancelled (this one is CANCELLED)']);
    expect((await call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CASH' })).statusCode).toBe(409);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });

  it("yesterday's pending order is not paid at yesterday's price: 409, still PENDING, and it can be cancelled", async () => {
    const { id, productId } = await create(cashier);
    await h.db.update(orders).set({ createdAt: new Date(Date.now() - 26 * 3600_000).toISOString() }).where(eq(orders.id, id));
    const res = await call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CASH' });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toContain('ring it again');
    expect((await h.db.select().from(orders).where(eq(orders.id, id)))[0]!.status).toBe('PENDING');
    expect((await call('POST', `/api/orders/${id}/cancel`, cashier, { reason: 'priced yesterday' })).statusCode).toBe(200);
    expect(await stock(productId)).toBe(5);
  });

  it('neither a pending nor a cancelled order can be voided', async () => {
    const { id } = await create(cashier);
    const refused = [400, 'Only paid orders can be voided; cancel a pending order instead'];
    expect(refusal(await call('POST', `/api/orders/${id}/void`, admin, { reason: 'x' }))).toEqual(refused);
    await call('POST', `/api/orders/${id}/cancel`, cashier, { reason: 'left' });
    expect(refusal(await call('POST', `/api/orders/${id}/void`, admin, { reason: 'x' }))).toEqual(refused);
  });

  it('pay and cancel are refused to showroom staff', async () => {
    const { id } = await create(cashier);
    expect((await call('POST', `/api/orders/${id}/pay`, sales, { payment_method: 'CASH' })).statusCode).toBe(403);
    expect((await call('POST', `/api/orders/${id}/cancel`, sales, { reason: 'x' })).statusCode).toBe(403);
  });
});

describe('the margin kept on a coin or bar line', () => {
  it('is the percent of a PERCENT type and 0 for a USD one', async () => {
    const usd = await addUnitType(h.db, 'COIN', { marginMode: 'USD', marginValue: '40.00', onHandQty: 1 });
    const pct = await addUnitType(h.db, 'OUNCE', { marginMode: 'PERCENT', marginValue: '25.00', onHandQty: 1 });
    const res = await postOrder(h.app, admin, { items: [{ item_kind: 'COIN', coin_type_id: usd.id, quantity: 1 }, { item_kind: 'OUNCE', ounce_type_id: pct.id, quantity: 1 }] });
    expect(res.json<{ items: { margin_percent: string }[] }>().items.map((i) => i.margin_percent)).toEqual(['0.00', '25.00']);
  });
});

describe('the total the customer saw', () => {
  // at rate 100.00, no VAT: 10.000 g of K18 = 750.00
  it('the matching total creates the order, as text or as a number', async () => {
    const p = await piece();
    for (const expected_total_usd of ['750.00', 750]) {
      const res = await call('POST', '/api/orders', cashier, { items: [line(p.id)], expected_total_usd });
      expect([res.statusCode, res.json().total_usd]).toEqual([201, '750.00']);
    }
    expect(await stock(p.id)).toBe(3);
  });

  it('the rate moved, or one cent off → 409 naming both totals; no order, no new customer, the stock untouched', async () => {
    const p = await piece();
    const rows = async () => [(await h.db.select().from(orders)).length, (await h.db.select().from(customers)).length, (await ledgerRows(h.db)).length];
    const before = await rows();
    const refused = async (shown: string, today: string) => {
      const res = await call('POST', '/api/orders', cashier, { items: [line(p.id)], customer: { name: 'Late', phone: phone() }, expected_total_usd: shown });
      expect([res.statusCode, res.json()]).toEqual([
        409, { detail: `The price changed while you were checking out: the screen showed ${shown}, today's price is ${today}. Refresh and confirm again.` },
      ]);
    };
    await refused('749.99', '750.00');
    await refused('750.01', '750.00');
    await h.db.update(goldRateOverrides).set({ rate24K: '105.00' });
    await refused('750.00', '787.50');
    expect(await rows()).toEqual(before);
    expect(await stock(p.id)).toBe(5);
  });

  it('a missing total → 422 naming the field; a third decimal → 422', async () => {
    const p = await piece();
    const none = await call('POST', '/api/orders', cashier, { items: [line(p.id)] });
    expect([none.statusCode, none.json().detail[0]]).toMatchObject([422, { type: 'missing', loc: ['body', 'expected_total_usd'] }]);
    const fine = await call('POST', '/api/orders', cashier, { items: [line(p.id)], expected_total_usd: '750.001' });
    expect([fine.statusCode, fine.json().detail[0]]).toMatchObject([422, { type: 'decimal_max_places' }]);
    expect(await stock(p.id)).toBe(5);
  });
});

describe('showroom staff (SALES)', () => {
  it('must give the customer, and a phone of at least 6 digits', async () => {
    const p = await piece();
    expect((await postOrder(h.app, sales, { items: [line(p.id)] })).statusCode).toBe(422);
    const short = await postOrder(h.app, sales, { items: [line(p.id)], customer: { name: 'Rana', phone: '12-34' } });
    expect(short.statusCode).toBe(422);
    expect(await stock(p.id)).toBe(5);
  });

  it('a new phone makes a customer; the same phone again reuses it', async () => {
    const tel = phone();
    const a = await create(sales, { customer: { name: 'Rana', phone: tel } });
    const b = await create(sales, { customer: { name: 'Rana H', phone: tel.replace(/ /g, '-'), email: 'rana@example.test' } });
    const [oa] = await h.db.select().from(orders).where(eq(orders.id, a.id));
    const [ob] = await h.db.select().from(orders).where(eq(orders.id, b.id));
    expect(oa!.customerId).not.toBeNull();
    expect(ob!.customerId).toBe(oa!.customerId);
    const [c] = await h.db.select().from(customers).where(eq(customers.id, oa!.customerId!));
    expect(c).toMatchObject({ name: 'Rana', email: 'rana@example.test', phoneKey: tel.replace(/\D/g, '').slice(3) });
  });

  it("a new customer's details are saved without the blanks around them, in USD, with no credit", async () => {
    const tel = phone();
    const { id } = await create(sales, { customer: { name: ' Nour ', phone: ` ${tel} `, email: ' nour@example.test ', notes: ' likes K21 ' } });
    const [o] = await h.db.select().from(orders).where(eq(orders.id, id));
    const [c] = await h.db.select().from(customers).where(eq(customers.id, o!.customerId!));
    expect(c).toMatchObject({ name: 'Nour', phone: tel, email: 'nour@example.test', notes: 'likes K21', currency: 'USD', creditLimit: '0.00' });
  });

  it.each([
    ['03 123 999', '+961 3 123 999'],
    ['71 555 001', '+961 71 555 001'],
  ])('the customer saved as %s is found as %s: by the lookup, and a second order attaches', async (local, abroad) => {
    const a = await create(sales, { customer: { name: 'Karim', phone: local } });
    const [oa] = await h.db.select().from(orders).where(eq(orders.id, a.id));
    const hit = await call('GET', `/api/customers/lookup?phone=${encodeURIComponent(abroad)}`, sales);
    expect(hit.json<{ id: string }[]>().map((c) => c.id)).toEqual([oa!.customerId]);
    const b = await create(sales, { customer: { name: 'Karim', phone: abroad } });
    const [ob] = await h.db.select().from(orders).where(eq(orders.id, b.id));
    expect(ob!.customerId).toBe(oa!.customerId);
  });

  it('an unknown customer_id is 404', async () => {
    const p = await piece();
    expect((await postOrder(h.app, sales, { items: [line(p.id)], customer_id: newId() })).statusCode).toBe(404);
  });

  it('sees only their own orders, and not the list, receipts or buybacks', async () => {
    const { id } = await create(sales, { customer: { name: 'Own', phone: phone() } });
    expect((await call('GET', `/api/orders/${id}`, sales)).statusCode).toBe(200);
    expect((await call('GET', `/api/orders/${id}`, sales2)).statusCode).toBe(404);
    expect((await call('GET', `/api/orders/${id}`, cashier)).statusCode).toBe(200);
    expect((await call('GET', '/api/orders', sales)).statusCode).toBe(403);
    expect((await call('GET', `/api/orders/${id}/receipt`, sales)).statusCode).toBe(403);
    expect((await call('GET', '/api/buybacks', sales)).statusCode).toBe(403);
    // nor pay out cash for a buyback, nor collect payment: the guard answers before the body is read
    expect((await call('POST', '/api/buybacks', sales, {})).statusCode).toBe(403);
    expect((await call('POST', `/api/orders/${id}/pay`, sales, { payment_method: 'CASH' })).statusCode).toBe(403);
  });
});

describe('customers', () => {
  it('lookup needs 4 digits and finds by phone prefix', async () => {
    const tel = phone();
    await create(sales, { customer: { name: 'Lookup Person', phone: tel } });
    const digits = tel.replace(/\D/g, '').slice(3); // the local form, as saved
    const few = await call('GET', `/api/customers/lookup?phone=${digits.slice(0, 3)}`, sales);
    expect(few.json()).toEqual([]);
    const hit = await call('GET', `/api/customers/lookup?phone=${digits.slice(0, 8)}`, sales);
    expect(hit.statusCode).toBe(200);
    expect(hit.json<{ name: string }[]>().map((c) => c.name)).toContain('Lookup Person');
  });

  it('list and detail are admin only and count paid orders', async () => {
    const tel = phone();
    const { id } = await create(cashier, { customer: { name: 'Stats Person', phone: tel } });
    await call('POST', `/api/orders/${id}/pay`, cashier, { payment_method: 'CASH' });
    expect((await call('GET', '/api/customers', cashier)).statusCode).toBe(403);
    const list = await call('GET', '/api/customers?search=Stats%20Person', admin);
    expect(list.statusCode, list.body).toBe(200);
    const { items, total } = list.json<{ items: { id: string; name: string }[]; total: number }>();
    expect(total).toBeGreaterThanOrEqual(1);
    const row = items.find((c) => c.name === 'Stats Person')!;
    const detail = await call('GET', `/api/customers/${row.id}`, admin);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(JSON.stringify(detail.json())).toContain(id);
    expect((await call('GET', `/api/customers/${newId()}`, admin)).statusCode).toBe(404);
  });

  it('PATCH edits the customer, keeps phone_key in step and writes CUSTOMER_UPDATED; a blank name is 422', async () => {
    const { id } = await create(sales, { customer: { name: 'Edit Me', phone: phone() } });
    const [o] = await h.db.select().from(orders).where(eq(orders.id, id));
    const cid = o!.customerId!;
    expect((await call('PATCH', `/api/customers/${cid}`, admin, { name: '  ' })).statusCode).toBe(422);
    const res = await call('PATCH', `/api/customers/${cid}`, admin, { name: 'Edited', phone: '03 123 456' });
    expect(res.statusCode, res.body).toBe(200);
    const [c] = await h.db.select().from(customers).where(eq(customers.id, cid));
    expect(c).toMatchObject({ name: 'Edited', phoneKey: '03123456' });
    expect((await ledgerRows(h.db, INVENTORY_EVENT.CUSTOMER_UPDATED)).some((r) => r.refId === cid)).toBe(true);
    expect((await call('PATCH', `/api/customers/${cid}`, cashier, { name: 'x' })).statusCode).toBe(403);
  });
});
