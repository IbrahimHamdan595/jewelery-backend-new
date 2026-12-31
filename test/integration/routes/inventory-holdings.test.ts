import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { categories, coinTypes, goldLots, orderItems, orders, ounceTypes, products, walkinBuybacks } from '../../../src/db/schema.js';
import { addUser, adminCookie, harness, login, seedRate, sessionOf, type Harness } from '../../helpers/app.js';
import { addCategory, addLot, addProduct, addUnitType } from '../../helpers/catalog.js';
import { postOrder } from '../../helpers/orders.js';
import { addBuyback } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
const PW = 'Cashier-Pass-1';

beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: PW });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', PW));
});
afterAll(() => h.close());
beforeEach(async () => {
  await h.db.delete(orderItems);
  await h.db.delete(orders);
  await h.db.delete(walkinBuybacks);
  await h.db.delete(products);
  await h.db.delete(categories);
  await h.db.delete(coinTypes);
  await h.db.delete(ounceTypes);
  await h.db.delete(goldLots);
});

const holdings = (cookie: string | null = admin) =>
  h.app.inject({ method: 'GET', url: '/api/inventory/holdings', headers: cookie ? { cookie } : {} });

describe('GET /api/inventory/holdings', () => {
  it('lists every piece on hand by karat, source and category, with pieces and grams', async () => {
    const rings = await addCategory(h.db, { nameEn: 'Rings', nameAr: 'خواتم' });
    await addProduct(h.db, { code: 'P-2', nameEn: 'Ring B', karat: 'K21', weightGrams: '4.000', onHandQty: 5, categoryId: rings.id });
    await addProduct(h.db, { code: 'P-1', nameEn: 'Ring A', karat: 'K21', weightGrams: '3.500', onHandQty: 1, categoryId: rings.id });
    await addProduct(h.db, { code: 'P-3', nameEn: 'Chain', karat: 'K18', weightGrams: '10.000', onHandQty: 2, category: 'Chains' });
    await addUnitType(h.db, 'COIN', { code: 'C-1', nameEn: 'Lira', karat: 'K21', weightGrams: '8.000', onHandQty: 3 });
    await addLot(h.db, { karat: 'K24', weightGrams: '20.000', weightRemainingGrams: '15.000', label: 'Safe box' });
    await addBuyback(h.db, { kind: 'USED_PRODUCT', karat: 'K21', weightGrams: '6.000', sellerName: 'Walk-in' });

    const res = await holdings();
    expect(res.statusCode).toBe(200);
    const { items } = res.json();
    expect(Object.keys(items[0])).toEqual(['source', 'karat', 'group_en', 'group_ar', 'id', 'code', 'name_en', 'name_ar', 'qty', 'grams']);
    expect(items.map((r: Record<string, unknown>) => [r.karat, r.source, r.group_en, r.name_en, r.qty, r.grams])).toEqual([
      ['K18', 'products', 'Chains', 'Chain', 2, '20.000'],
      ['K21', 'products', 'Rings', 'Ring A', 1, '3.500'],
      ['K21', 'products', 'Rings', 'Ring B', 5, '20.000'],
      ['K21', 'coins', null, 'Lira', 3, '24.000'],
      ['K21', 'used', null, 'Walk-in', 1, '6.000'],
      ['K24', 'lots', null, 'Safe box', null, '15.000'],
    ]);
    expect(items[1].group_ar).toBe('خواتم');
  });

  it('a product with only the category text gets the saved category it names, Arabic name included', async () => {
    await addCategory(h.db, { nameEn: 'Rings', nameAr: 'خواتم' });
    await addProduct(h.db, { code: 'P-1', category: 'Rings', categoryId: null, onHandQty: 1 });
    await addProduct(h.db, { code: 'P-2', category: 'Anklets', categoryId: null, onHandQty: 1 });
    const { items } = (await holdings()).json();
    expect(items.map((r: Record<string, unknown>) => [r.code, r.group_en, r.group_ar])).toEqual([['P-2', 'Anklets', null], ['P-1', 'Rings', 'خواتم']]);
  });

  it('leaves out what is not on hand: sold-out, melted, depleted', async () => {
    await addProduct(h.db, { code: 'P-0', onHandQty: 0 });
    await addProduct(h.db, { code: 'P-M', status: 'MELTED', onHandQty: 1 });
    await addLot(h.db, { isDepleted: true });
    await addUnitType(h.db, 'OUNCE', { onHandQty: 0 });
    expect((await holdings()).json().items).toEqual([]);
  });

  describe('pieces a PENDING order holds', () => {
    const send = (url: string, payload: object) => h.app.inject({ method: 'POST', url, headers: { cookie: admin }, payload });
    const seen = async () => (await holdings()).json().items.map((r: Record<string, unknown>) => [r.source, r.code, r.qty, r.grams]);
    /** One ring, two coins of three and one bar on a pending order. */
    const pendingOrder = async () => {
      await seedRate(h.db, { rate24k: '100.00', ageMinutes: 0 });
      const p = await addProduct(h.db, { code: 'P-1', karat: 'K21', weightGrams: '3.500', onHandQty: 1 });
      const c = await addUnitType(h.db, 'COIN', { code: 'C-1', karat: 'K21', weightGrams: '8.000', onHandQty: 3 });
      const o = await addUnitType(h.db, 'OUNCE', { code: 'O-1', karat: 'K21', weightGrams: '31.100', onHandQty: 1 });
      const all = [['products', 'P-1', 1, '3.500'], ['coins', 'C-1', 3, '24.000'], ['ounces', 'O-1', 1, '31.100']];
      expect(await seen()).toEqual(all);
      const res = await postOrder(h.app, admin, {
        items: [{ product_id: p.id }, { item_kind: 'COIN', coin_type_id: c.id, quantity: 2 }, { item_kind: 'OUNCE', ounce_type_id: o.id }],
      });
      expect(res.statusCode, res.body).toBe(201);
      return { id: res.json<{ id: string }>().id, all };
    };

    it('are still listed with their grams; paying the order drops them', async () => {
      const { id, all } = await pendingOrder();
      expect(await seen()).toEqual(all);
      expect((await send(`/api/orders/${id}/pay`, { payment_method: 'CASH' })).statusCode).toBe(200);
      expect(await seen()).toEqual([['coins', 'C-1', 1, '8.000']]);
    });

    it('stay once when the order is cancelled', async () => {
      const { id, all } = await pendingOrder();
      expect((await send(`/api/orders/${id}/cancel`, { reason: 'left' })).statusCode).toBe(200);
      expect(await seen()).toEqual(all);
    });

    it('count alone when the rest of the design was melted meanwhile', async () => {
      await seedRate(h.db, { rate24k: '100.00', ageMinutes: 0 });
      const p = await addProduct(h.db, { code: 'P-1', weightGrams: '3.500', onHandQty: 2 });
      expect((await postOrder(h.app, admin, { items: [{ product_id: p.id }] })).statusCode).toBe(201);
      await h.db.update(products).set({ status: 'MELTED', onHandQty: 0 });
      expect(await seen()).toEqual([['products', 'P-1', 1, '3.500']]);
    });
  });

  it('is for the admin only', async () => {
    expect((await holdings(null)).statusCode).toBe(401);
    expect((await holdings(cashier)).statusCode).toBe(403);
  });
});
