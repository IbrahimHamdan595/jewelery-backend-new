import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settings, supplierBalances, supplierPayments, supplierPurchaseItems, supplierPurchases, suppliers } from '../../../src/db/schema.js';
import { addUser, adminCookie, harness, login, sessionOf, type Harness } from '../../helpers/app.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { countQueries, snapshotSelects } from '../../helpers/gl.js';
import { addPurchase, addSupplier, addSupplierBalance } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
const PW = 'Cashier-Pass-1';

beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: PW });
  await addUser(h.db, { email: 'accountant@example.test', password: PW, role: 'ACCOUNTANT' });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', PW));
  accountant = sessionOf(await login(h.app, 'accountant@example.test', PW));
});
afterAll(() => h.close());
beforeEach(async () => {
  await h.db.delete(supplierPurchaseItems);
  await h.db.delete(supplierPurchases);
  await h.db.delete(supplierPayments);
  await h.db.delete(supplierBalances);
  await h.db.delete(suppliers);
});

const get = (url: string, cookie: string | null = admin) => h.app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
type List = { items: { id: string; supplier_name: string; item_count: number }[]; total: number; page: number; page_size: number };
const list = async (qs = '') => (await get(`/api/suppliers/purchases/list${qs}`)).json() as List;
const ids = async (qs = '') => (await list(qs)).items.map((i) => i.id);

describe('access and input', () => {
  it('401 without a session; 403 for a cashier and an accountant; NUL → 422; 414; trailing slash → 404', async () => {
    const p = await addPurchase(h.db);
    const urls = ['/api/suppliers/purchases/list', `/api/suppliers/purchases/${p.id}/receipt`, '/api/accounts-payable'];
    for (const url of urls) {
      expect((await get(url, null)).statusCode).toBe(401);
      for (const who of [cashier, accountant]) {
        const res = await get(url, who);
        expect([res.statusCode, res.json()]).toEqual([403, { detail: 'Admin access required' }]);
      }
      expect((await get(url)).statusCode).toBe(200);
    }
    expect((await get('/api/suppliers/purchases/list?supplier_id=a%00b')).statusCode).toBe(422);
    expect((await get('/api/suppliers/purchases/a%00b/receipt')).statusCode).toBe(422);
    expect((await get(`/api/suppliers/purchases/${'a'.repeat(101)}/receipt`)).statusCode).toBe(414);
    expect((await get('/api/accounts-payable/')).statusCode).toBe(404);
  });
});

describe('receipt', () => {
  it("the port of test_receipt_endpoints 4.2: 5 Gold Liras at 600.00 → description 'Gold Lira', quantity '5', line_total '3000.00'", async () => {
    const coin = await addUnitType(h.db, 'COIN', { nameEn: 'Gold Lira' });
    const sup = await addSupplier(h.db, { name: 'Acme Gold' });
    const p = await addPurchase(h.db, { supplierId: sup.id, paymentMode: 'MIXED', occurredAt: '2026-02-03T10:00:00Z', notes: 'note' }, [
      { itemKind: 'COIN', coinTypeId: coin.id, quantity: 5, unitCostUsd: '600.00', karat: 'K21', weightGrams: '8.000' },
    ]);
    const [shop] = await h.db.select().from(settings).where(eq(settings.id, 'singleton'));
    const res = await get(`/api/suppliers/purchases/${p.id}/receipt`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      type: 'SUPPLIER_PURCHASE', reference: p.id, issued_at: '2026-02-03T10:00:00Z', store: { name: shop?.storeName },
      party: { role: 'supplier', name: 'Acme Gold', phone: null }, payment_method: 'MIXED', notes: 'note',
      lines: [{ description: 'Gold Lira', quantity: '5', unit_price: '600.00', line_total: '3000.00', karat: '21K', weight_grams: '8.000' }],
      totals: { subtotal: '3000.00', total_usd: '3000.00' },
    });
    expect(Object.keys(res.json() as object)).toEqual(['type', 'reference', 'issued_at', 'store', 'cashier_name', 'party', 'lines', 'totals', 'payment_method', 'notes']);
  });

  it("a product line takes the product's name; a pure-gold line falls back to 'Pure Gold' (lines as sent; this does not prove the ORDER BY)", async () => {
    const product = await addProduct(h.db, { nameEn: 'Polished Ring' });
    const p = await addPurchase(h.db, {}, [
      { itemKind: 'PRODUCT', productId: product.id, unitCostUsd: '10.00' },
      { itemKind: 'PURE_GOLD', unitCostUsd: '20.00', karat: 'K24', weightGrams: '1.000' },
    ]);
    const lines = ((await get(`/api/suppliers/purchases/${p.id}/receipt`)).json() as { lines: { description: string }[] }).lines;
    expect(lines.map((l) => l.description)).toEqual(['Polished Ring', 'Pure Gold']);
  });

  it("an unknown id → 404 'Purchase not found'", async () => {
    const res = await get('/api/suppliers/purchases/nope/receipt');
    expect([res.statusCode, res.json()]).toEqual([404, { detail: 'Purchase not found' }]);
  });

  it('no settings row → 500, and the settings row is back afterwards', async () => {
    const p = await addPurchase(h.db);
    const [shop] = await h.db.select().from(settings).where(eq(settings.id, 'singleton'));
    await h.db.delete(settings);
    try {
      expect((await get(`/api/suppliers/purchases/${p.id}/receipt`)).statusCode).toBe(500);
    } finally {
      await h.db.insert(settings).values(shop!);
    }
  });

  it('three queries: one begin, three selects in the snapshot, one commit, nothing else', async () => {
    const coin = await addUnitType(h.db, 'COIN');
    const p = await addPurchase(h.db, {}, [{ itemKind: 'COIN', coinTypeId: coin.id, quantity: 1, unitCostUsd: '1.00' }]);
    const { texts } = await countQueries(() => get(`/api/suppliers/purchases/${p.id}/receipt`));
    expect(snapshotSelects(texts)).toBe(3);
    expect(texts.filter((t) => t.startsWith('begin'))).toHaveLength(1);
    expect(texts).toHaveLength(6); // the auth lookup, begin, three selects, commit
  });
});

describe('purchase list', () => {
  it('newest first, item_count, supplier_name, the supplier filter, page 2', async () => {
    const a = await addSupplier(h.db, { name: 'Alpha' });
    const b = await addSupplier(h.db, { name: 'Beta' });
    const old = await addPurchase(h.db, { supplierId: a.id, occurredAt: '2026-01-01T00:00:00Z' }, [{ itemKind: 'COIN', quantity: 1 }, { itemKind: 'COIN', quantity: 2 }]);
    const mid = await addPurchase(h.db, { supplierId: b.id, occurredAt: '2026-02-01T00:00:00Z' }, [{ itemKind: 'COIN', quantity: 1 }]);
    const recent = await addPurchase(h.db, { supplierId: a.id, occurredAt: '2026-03-01T00:00:00Z' });
    const all = await list();
    expect(all.items.map((i) => [i.id, i.supplier_name, i.item_count])).toEqual([[recent.id, 'Alpha', 0], [mid.id, 'Beta', 1], [old.id, 'Alpha', 2]]);
    expect(Object.keys(all.items[0] as object)).toEqual(['id', 'supplier_id', 'supplier_name', 'occurred_at', 'payment_mode', 'total_cash_due', 'total_grams_due_by_karat', 'item_count', 'notes']);
    expect([all.total, all.page, all.page_size]).toEqual([3, 1, 20]);
    expect(await ids(`?supplier_id=${a.id}`)).toEqual([recent.id, old.id]);
    expect(await ids('?supplier_id=')).toEqual([recent.id, mid.id, old.id]);
    const p2 = await list('?page=2&page_size=2');
    expect([p2.items.map((i) => i.id), p2.total]).toEqual([[old.id], 3]);
  });

  it('day 2026-04-01 lists a purchase at 2026-03-31T22:30:00Z (Beirut) and not one at 2026-04-01T21:30:00Z', async () => {
    const inn = await addPurchase(h.db, { occurredAt: '2026-03-31T22:30:00Z' });
    await addPurchase(h.db, { occurredAt: '2026-04-01T21:30:00Z' });
    expect(await ids('?granularity=day&date=2026-04-01')).toEqual([inn.id]);
    expect((await get('/api/suppliers/purchases/list?granularity=day&date=2026-02-30')).statusCode).toBe(422);
  });

  it('a granularity alone, or a date alone, is no calendar filter (Python filters only when both are given)', async () => {
    const a = await addPurchase(h.db, { occurredAt: '2026-03-31T22:30:00Z' });
    const b = await addPurchase(h.db, { occurredAt: '2026-05-10T10:00:00Z' });
    const both = [b.id, a.id];
    expect(await ids('?granularity=day')).toEqual(both);
    expect(await ids('?date=2026-04-01')).toEqual(both);
  });

  it('page_size 101 → 422; page 0 → 422', async () => {
    expect((await get('/api/suppliers/purchases/list?page_size=101')).statusCode).toBe(422);
    expect((await get('/api/suppliers/purchases/list?page=0')).statusCode).toBe(422);
  });

  it('two queries: one begin, two selects in the snapshot, one commit, whatever the number of purchases', async () => {
    for (let i = 0; i < 3; i++) await addPurchase(h.db, {}, [{ itemKind: 'COIN', quantity: 1 }]);
    const { texts } = await countQueries(() => get('/api/suppliers/purchases/list'));
    expect(snapshotSelects(texts)).toBe(2);
    expect(texts.filter((t) => t.startsWith('begin'))).toHaveLength(1);
    expect(texts).toHaveLength(5); // the auth lookup, begin, two selects, commit
  });
});

describe('accounts payable', () => {
  it("nothing owed → {total_cash_owed: '0', total_grams_owed_by_karat: {}, suppliers: []}", async () => {
    const s = await addSupplier(h.db);
    await addSupplierBalance(h.db, { supplierId: s.id, balance: '0.000' });
    expect((await get('/api/accounts-payable')).json()).toEqual({ total_cash_owed: '0', total_grams_owed_by_karat: {}, suppliers: [] });
  });

  it('CASH 500.000 and GOLD K21 25.000 at one supplier, CASH 12.500 at another → totals and suppliers by name, zero rows hidden', async () => {
    const zed = await addSupplier(h.db, { name: 'Zed' });
    const amy = await addSupplier(h.db, { name: 'Amy' });
    await addSupplierBalance(h.db, { supplierId: zed.id, unit: 'GOLD', karat: 'K21', balance: '25.000' });
    await addSupplierBalance(h.db, { supplierId: zed.id, unit: 'CASH', karat: '', balance: '500.000' });
    await addSupplierBalance(h.db, { supplierId: zed.id, unit: 'GOLD', karat: 'K18', balance: '0.000' });
    await addSupplierBalance(h.db, { supplierId: amy.id, balance: '12.500' });
    const res = await get('/api/accounts-payable');
    expect(res.json()).toEqual({
      total_cash_owed: '512.500',
      total_grams_owed_by_karat: { K21: '25.000' },
      suppliers: [
        { supplier_id: amy.id, supplier_name: 'Amy', balances: [{ unit: 'CASH', karat: null, balance: '12.500' }] },
        { supplier_id: zed.id, supplier_name: 'Zed', balances: [{ unit: 'CASH', karat: null, balance: '500.000' }, { unit: 'GOLD', karat: 'K21', balance: '25.000' }] },
      ],
    });
  });

  it("gold owed and no CASH row → total_cash_owed '0'", async () => {
    const s = await addSupplier(h.db);
    await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '3.000' });
    expect((await get('/api/accounts-payable')).json()).toMatchObject({ total_cash_owed: '0', total_grams_owed_by_karat: { K21: '3.000' } });
  });

  it('one query', async () => {
    const s = await addSupplier(h.db);
    await addSupplierBalance(h.db, { supplierId: s.id, balance: '1.000' });
    const { texts } = await countQueries(() => get('/api/accounts-payable'));
    expect(texts.filter((t) => t.startsWith('select'))).toHaveLength(2); // the auth lookup, then the balances
    expect(texts).toHaveLength(2);
  });
});
