import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { customers, users } from '../../../src/db/schema.js';
import { addCustomer } from '../../helpers/ar.js';
import { adminCookie, harness, ledgerRows, type Harness } from '../../helpers/app.js';
import { addCategory, addProduct, addUnitType, firstUserId } from '../../helpers/catalog.js';
import { countQueries } from '../../helpers/gl.js';
import { addOrder, addOrderLine } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
});
afterAll(() => h.close());

const call = (method: 'GET' | 'PATCH', url: string, payload?: object) =>
  h.app.inject({ method, url: `/api/customers${url}`, headers: { cookie: admin }, ...(payload ? { payload } : {}) });
const answer = (res: Awaited<ReturnType<typeof call>>) => [res.statusCode, res.json<{ detail: unknown }>().detail];
const NONE = { paid_orders: 0, pending_orders: 0, cancelled_orders: 0, total_spent: '0.00', avg_order_value: '0.00', last_order_at: null };

describe('GET /api/customers/:id', () => {
  it('a customer with no orders: zero stats and empty lists', async () => {
    const c = await addCustomer(h.db, { name: 'Never Bought', createdAt: '2026-06-01T00:00:00Z' });
    expect((await call('GET', `/${c.id}`)).json()).toEqual({
      id: c.id, name: 'Never Bought', phone: null, email: null, notes: null, created_at: '2026-06-01T00:00:00Z', created_by_name: null,
      stats: NONE, top_items: [], categories: [], karats: [], orders: [],
    });
  });

  it('what they bought and did not: stats, items, categories and karats, a voided order counted nowhere but in the list', async () => {
    const adminId = await firstUserId(h.db);
    const c = await addCustomer(h.db, { name: 'Regular', phone: '03 111 222', phoneKey: '03111222', email: 'r@example.test', notes: 'VIP', createdBy: adminId });
    const rings = await addCategory(h.db, { nameEn: 'Fine Rings', nameAr: 'خواتم' });
    const plain = await addCategory(h.db, { nameEn: 'Chains', nameAr: '' });
    const ring = await addProduct(h.db, { categoryId: rings.id });
    const chain = await addProduct(h.db, { categoryId: plain.id });
    const loose = await addProduct(h.db, { category: 'Loose' });
    const coin = await addUnitType(h.db, 'COIN');
    const order = (over: Parameters<typeof addOrder>[1]) => addOrder(h.db, { customerId: c.id, ...over });
    const paid = await order({ totalUsd: '100.00', createdAt: '2026-06-01T10:00:00Z', paidAt: '2026-06-01T11:00:00Z' });
    const partly = await order({ totalUsd: '50.01', status: 'PARTIALLY_REFUNDED', createdAt: '2026-06-02T10:00:00Z' });
    const refunded = await order({ totalUsd: '30.00', status: 'REFUNDED', createdAt: '2026-06-03T10:00:00Z' });
    const pending = await order({ totalUsd: '20.00', status: 'PENDING', paymentMethod: null, createdAt: '2026-06-04T10:00:00Z' });
    const cancelled = await order({ totalUsd: '10.00', status: 'CANCELLED', paymentMethod: null, createdAt: '2026-06-05T10:00:00Z' });
    const voided = await order({ totalUsd: '900.00', status: 'VOIDED', createdAt: '2026-06-06T10:00:00Z' });
    const ringLine = { productId: ring.id, productCode: 'RING', productName: 'Ring', karat: 'K18' } as const;
    await addOrderLine(h.db, paid.id, { ...ringLine, quantity: 3 });
    await addOrderLine(h.db, partly.id, { ...ringLine, quantity: 2, refundedQty: 1 });
    await addOrderLine(h.db, refunded.id, { productId: chain.id, productCode: 'CHAIN', productName: 'Chain', karat: 'K21', quantity: 1 });
    await addOrderLine(h.db, pending.id, { itemKind: 'COIN', coinTypeId: coin.id, productCode: 'COIN', productName: 'Coin', karat: 'K22', quantity: 2 });
    await addOrderLine(h.db, cancelled.id, { productId: loose.id, productCode: 'LOOSE', productName: 'Loose', karat: 'K18', quantity: 1 });
    await addOrderLine(h.db, voided.id, { ...ringLine, quantity: 9 });

    const body = (await call('GET', `/${c.id}`)).json();
    const [me] = await h.db.select({ name: users.name }).from(users).where(eq(users.id, adminId));
    expect(body).toMatchObject({ phone: '03 111 222', email: 'r@example.test', notes: 'VIP', created_by_name: me!.name });
    // kept money is COMPLETED + PARTIALLY_REFUNDED: 150.01 over 2 orders = 75.005, half-even 75.00
    expect(body.stats).toEqual({ paid_orders: 3, pending_orders: 1, cancelled_orders: 1, total_spent: '150.01', avg_order_value: '75.00', last_order_at: '2026-06-05T10:00:00Z' });
    expect(body.top_items).toEqual([
      { product_code: 'RING', product_name: 'Ring', item_kind: 'PRODUCT', karat: 'K18', orders: 2, bought_qty: 4, not_bought_qty: 0, last_at: '2026-06-02T10:00:00Z' },
      { product_code: 'CHAIN', product_name: 'Chain', item_kind: 'PRODUCT', karat: 'K21', orders: 1, bought_qty: 1, not_bought_qty: 0, last_at: '2026-06-03T10:00:00Z' },
      { product_code: 'COIN', product_name: 'Coin', item_kind: 'COIN', karat: 'K22', orders: 1, bought_qty: 0, not_bought_qty: 2, last_at: '2026-06-04T10:00:00Z' },
      { product_code: 'LOOSE', product_name: 'Loose', item_kind: 'PRODUCT', karat: 'K18', orders: 1, bought_qty: 0, not_bought_qty: 1, last_at: '2026-06-05T10:00:00Z' },
    ]);
    // a coin has no category; an empty Arabic name reads null, and so does a product's own text category
    expect(body.categories).toEqual([
      { key: 'Fine Rings', label_en: 'Fine Rings', label_ar: 'خواتم', bought_qty: 4, not_bought_qty: 0 },
      { key: 'Chains', label_en: 'Chains', label_ar: null, bought_qty: 1, not_bought_qty: 0 },
      { key: 'Loose', label_en: 'Loose', label_ar: null, bought_qty: 0, not_bought_qty: 1 },
    ]);
    expect(body.karats).toEqual([
      { key: 'K18', label_en: 'K18', label_ar: null, bought_qty: 4, not_bought_qty: 1 },
      { key: 'K22', label_en: 'K22', label_ar: null, bought_qty: 0, not_bought_qty: 2 },
      { key: 'K21', label_en: 'K21', label_ar: null, bought_qty: 1, not_bought_qty: 0 },
    ]);
    expect(body.orders.map((o: { id: string }) => o.id)).toEqual([voided, cancelled, pending, refunded, partly, paid].map((o) => o.id));
    expect(body.orders.at(-1)).toEqual({
      id: paid.id, order_number: paid.orderNumber, status: 'COMPLETED', payment_method: 'CASH', total_usd: '100.00', item_count: 1,
      created_at: '2026-06-01T10:00:00Z', paid_at: '2026-06-01T11:00:00Z',
    });
  });

  it('unknown → 404 Customer not found, on GET and PATCH', async () => {
    expect(answer(await call('GET', `/${newId()}`))).toEqual([404, 'Customer not found']);
    expect(answer(await call('PATCH', `/${newId()}`, { name: 'x' }))).toEqual([404, 'Customer not found']);
  });
});

describe('GET /api/customers', () => {
  const ids = async (h2: Harness, cookie: string, qs: string) => {
    const res = await h2.app.inject({ method: 'GET', url: `/api/customers${qs}`, headers: { cookie } });
    expect(res.statusCode, `${qs} ${res.body}`).toBe(200);
    return res.json<{ items: { id: string }[] }>().items.map((c) => c.id);
  };

  it('every sort, the default (recent) and the search by name, email or phone; blanks around the search are dropped', async () => {
    const t = await harness(); // its own database: the list is every customer
    try {
      const cookie = await adminCookie(t.app);
      const [a, b, c, d] = ['a', 'b', 'c', 'd'];
      await addCustomer(t.db, { id: a, name: 'Dana', email: 'dana@mail.test', phoneKey: '03111222', createdAt: '2026-06-01T00:00:00Z' });
      await addCustomer(t.db, { id: b, name: 'Carl', email: 'carl@mail.test', phoneKey: '71333444' });
      await addCustomer(t.db, { id: c, name: 'Bell' });
      await addCustomer(t.db, { id: d, name: 'Abed' }); // no orders
      const order = (customerId: string, totalUsd: string, day: string) => addOrder(t.db, { customerId, totalUsd, createdAt: `2026-06-${day}T10:00:00Z` });
      await order(a, '500.00', '01');
      await order(b, '10.00', '02');
      await order(b, '10.00', '03');
      await order(b, '10.00', '04');
      await order(c, '100.00', '05');
      await order(c, '100.00', '06');
      expect(await ids(t, cookie, '')).toEqual([c, b, a, d]);
      expect(await ids(t, cookie, '?sort=recent')).toEqual([c, b, a, d]);
      expect(await ids(t, cookie, '?sort=spent')).toEqual([a, c, b, d]);
      expect(await ids(t, cookie, '?sort=orders')).toEqual([b, c, a, d]);
      expect(await ids(t, cookie, '?sort=name')).toEqual([d, c, b, a]);
      expect(await ids(t, cookie, '?search=%20dan%20')).toEqual([a]);
      expect(await ids(t, cookie, '?search=carl%40mail')).toEqual([b]);
      expect(await ids(t, cookie, '?search=333%20444')).toEqual([b]);
      expect(await ids(t, cookie, '?search=nobody')).toEqual([]);
      const page = await t.app.inject({ method: 'GET', url: '/api/customers?search=dana', headers: { cookie } });
      expect(page.json()).toEqual({
        items: [{
          id: a, name: 'Dana', phone: null, email: 'dana@mail.test', created_at: '2026-06-01T00:00:00Z',
          paid_orders: 1, pending_orders: 0, cancelled_orders: 0, total_spent: '500.00', avg_order_value: '500.00', last_order_at: '2026-06-01T10:00:00Z',
        }],
        total: 1,
      });
    } finally {
      await t.close();
    }
  });

  it('a trailing slash → 404; an unknown sort → 422', async () => {
    expect((await call('GET', '/')).statusCode).toBe(404);
    expect((await call('GET', '?sort=x')).statusCode).toBe(422);
  });
});

describe('GET /api/customers/lookup', () => {
  it('four digits are enough; a phone with no digits asks the database nothing', async () => {
    const c = await addCustomer(h.db, { name: 'Four', phoneKey: '76543210' });
    expect((await call('GET', '/lookup?phone=7654')).json()).toEqual([{ id: c.id, name: 'Four', phone: null, email: null, paid_orders: 0 }]);
    const { result, texts } = await countQueries(() => call('GET', '/lookup?phone=abc'));
    expect(result.json()).toEqual([]);
    expect(texts.filter((x) => x.includes('phone_key'))).toEqual([]);
  });
});

describe('PATCH /api/customers/:id', () => {
  const row = async (id: string) => (await h.db.select().from(customers).where(eq(customers.id, id)))[0]!;
  const events = async (id: string) => (await ledgerRows(h.db, INVENTORY_EVENT.CUSTOMER_UPDATED)).filter((r) => r.refId === id);

  it('trims what is sent, clears what is blank, leaves what is absent; the event names the customer and carries the diff alone', async () => {
    const c = await addCustomer(h.db, { name: 'Old', phone: '03 999 888', phoneKey: '03999888', email: 'old@example.test', notes: 'keep' });
    expect((await call('PATCH', `/${c.id}`, { name: '  New ', phone: ' 71 222 333 ', email: '   ' })).statusCode).toBe(200);
    expect(await row(c.id)).toMatchObject({ name: 'New', phone: '71 222 333', phoneKey: '71222333', email: null, notes: 'keep' });
    const [e, ...more] = await events(c.id);
    expect(more).toEqual([]);
    expect(e).toMatchObject({ refType: 'customer', actorUserId: await firstUserId(h.db) });
    expect(e!.payload).toEqual({ diff: { name: { from: 'Old', to: 'New' }, phone: { from: '03 999 888', to: '71 222 333' }, email: { from: 'old@example.test', to: null } } });
  });

  it('nothing changed → 200 and no event; a blank name → 422 Customer name is required', async () => {
    const c = await addCustomer(h.db, { name: 'Same', phone: '03 777 666', phoneKey: '03777666' });
    expect((await call('PATCH', `/${c.id}`, { name: 'Same' })).statusCode).toBe(200);
    expect(await events(c.id)).toEqual([]);
    expect(answer(await call('PATCH', `/${c.id}`, { name: '  ' }))).toEqual([422, 'Customer name is required']);
  });
});
