import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { coinTypes, ounceTypes, products } from '../../../src/db/schema.js';
import { addUser, adminCookie, harness, login, sessionOf, type Harness } from '../../helpers/app.js';
import { addProduct } from '../../helpers/catalog.js';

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
  await h.db.delete(products);
  await h.db.delete(coinTypes);
  await h.db.delete(ounceTypes);
});

const alerts = (cookie: string | null = admin) => h.app.inject({ method: 'GET', url: '/api/inventory/alerts', headers: cookie ? { cookie } : {} });

const unit = (over: Partial<typeof coinTypes.$inferInsert>) => ({
  id: newId(),
  code: `U-${newId()}`,
  nameEn: 'Unit',
  karat: 'K21' as const,
  weightGrams: '8.000',
  marginMode: 'USD' as const,
  ...over,
});
const addCoin = (over: Partial<typeof coinTypes.$inferInsert>) => h.db.insert(coinTypes).values(unit(over));
const addOunce = (over: Partial<typeof ounceTypes.$inferInsert>) => h.db.insert(ounceTypes).values(unit(over));

describe('alerts', () => {
  it('a coin, a bar and a product at or below their minimum, in kind then code order', async () => {
    await addProduct(h.db, { code: 'P-1', nameEn: 'Ring', onHandQty: 1, minStockQty: 2 });
    await addOunce({ code: 'B-1', nameEn: 'Bar', onHandQty: 3, minStockQty: 3 });
    await addCoin({ code: 'C-2', nameEn: 'Coin two', onHandQty: 0, minStockQty: 5 });
    await addCoin({ code: 'C-1', nameEn: 'Coin one', onHandQty: 1, minStockQty: 1 });
    const res = await alerts();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['below_threshold', 'total']);
    expect(body.total).toBe(4);
    expect(body.below_threshold.map((r: { kind: string; code: string }) => [r.kind, r.code])).toEqual([['COIN', 'C-1'], ['COIN', 'C-2'], ['OUNCE', 'B-1'], ['PRODUCT', 'P-1']]);
    expect(Object.keys(body.below_threshold[0])).toEqual(['kind', 'id', 'code', 'name_en', 'on_hand_qty', 'min_stock_qty']);
    expect(body.below_threshold[2]).toMatchObject({ name_en: 'Bar', on_hand_qty: 3, min_stock_qty: 3 });
  });

  it('inactive rows, a null minimum and products MELTED or INACTIVE are excluded', async () => {
    await addCoin({ code: 'C-off', isActive: false, onHandQty: 0, minStockQty: 5 });
    await addCoin({ code: 'C-null', onHandQty: 0, minStockQty: null });
    await addOunce({ code: 'B-off', isActive: false, onHandQty: 0, minStockQty: 5 });
    await addOunce({ code: 'B-null', onHandQty: 0, minStockQty: null });
    await addProduct(h.db, { code: 'P-off', isActive: false, onHandQty: 0, minStockQty: 5 });
    await addProduct(h.db, { code: 'P-null', onHandQty: 0, minStockQty: null });
    await addProduct(h.db, { code: 'P-melted', status: 'MELTED', onHandQty: 0, minStockQty: 5 });
    await addProduct(h.db, { code: 'P-inactive', status: 'INACTIVE', onHandQty: 0, minStockQty: 5 });
    await addProduct(h.db, { code: 'P-sold', status: 'SOLD', onHandQty: 0, minStockQty: 5 });
    await addProduct(h.db, { code: 'P-reserved', status: 'RESERVED', onHandQty: 0, minStockQty: 5 });
    const codes = (await alerts()).json().below_threshold.map((r: { code: string }) => r.code);
    expect(codes).toEqual(['P-reserved', 'P-sold']);
  });

  it('above the minimum is not an alert', async () => {
    await addCoin({ code: 'C-ok', onHandQty: 6, minStockQty: 5 });
    await addOunce({ code: 'B-ok', onHandQty: 2, minStockQty: 1 });
    await addProduct(h.db, { code: 'P-ok', onHandQty: 2, minStockQty: 1 });
    expect((await alerts()).json()).toEqual({ below_threshold: [], total: 0 });
  });

  it('empty → {below_threshold: [], total: 0}', async () => {
    expect((await alerts()).json()).toEqual({ below_threshold: [], total: 0 });
  });

  it('no session → 401; cashier → 403', async () => {
    expect((await alerts(null)).statusCode).toBe(401);
    const res = await alerts(cashier);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ detail: 'Admin access required' });
  });
});
