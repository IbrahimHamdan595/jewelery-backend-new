import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { supplierBalances, supplierPayments, supplierPurchaseItems, supplierPurchases, suppliers } from '../../../src/db/schema.js';
import { addUser, adminCookie, harness, heldNoKeyUpdate, holdRowLock, ledgerRows, login, race, sessionOf, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { firstUserId } from '../../helpers/catalog.js';
import { countQueries, snapshotSelects } from '../../helpers/gl.js';
import { addPurchase, addSupplier } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
const PW = 'Cashier-Pass-1';
const KEYS = ['id', 'name', 'contact_name', 'phone', 'email', 'address', 'default_currency', 'payment_terms', 'notes', 'is_active', 'created_at', 'updated_at'];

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

type M = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const call = (method: M, url: string, payload?: unknown, cookie: string | null = admin) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const row = async (id: string) => (await h.db.select().from(suppliers).where(eq(suppliers.id, id)))[0]!;
const events = async (type: string, refId?: string) => (await ledgerRows(h.db, type)).filter((r) => refId === undefined || r.refId === refId);
const owe = (supplierId: string, unit: 'CASH' | 'GOLD', karat: string, balance: string) => h.db.insert(supplierBalances).values({ supplierId, unit, karat, balance });
const names = (res: { json(): unknown }) => (res.json() as { items: Array<{ name: string }> }).items.map((i) => i.name);

describe('access and input', () => {
  it('401 without a session; 403 for a cashier and an accountant, on every route', async () => {
    const s = await addSupplier(h.db);
    const routes: Array<[M, string]> = [['GET', '/api/suppliers'], ['POST', '/api/suppliers'], ['PATCH', `/api/suppliers/${s.id}`], ['DELETE', `/api/suppliers/${s.id}`], ['GET', `/api/suppliers/${s.id}`]];
    for (const [m, url] of routes) {
      const body = m === 'POST' || m === 'PATCH' ? {} : undefined;
      expect((await call(m, url, body, null)).statusCode).toBe(401);
      for (const who of [cashier, accountant]) {
        const res = await call(m, url, body, who);
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ detail: 'Admin access required' });
      }
    }
    expect((await row(s.id)).isActive).toBe(true);
  });

  it('NUL in a body text, in search and in :id → 422', async () => {
    const s = await addSupplier(h.db);
    expect((await call('POST', '/api/suppliers', { name: 'a\u0000b' })).statusCode).toBe(422);
    expect((await call('POST', '/api/suppliers', { name: 'ok', notes: 'a\u0000b' })).statusCode).toBe(422);
    expect((await call('PATCH', `/api/suppliers/${s.id}`, { phone: 'a\u0000b' })).statusCode).toBe(422);
    expect((await call('GET', '/api/suppliers?search=a%00b')).statusCode).toBe(422);
    for (const m of ['GET', 'PATCH', 'DELETE'] as const) expect((await call(m, '/api/suppliers/a%00b', m === 'PATCH' ? {} : undefined)).statusCode).toBe(422);
  });

  it(':id of 101 characters → 414; a trailing slash → 404', async () => {
    expect((await call('GET', `/api/suppliers/${'a'.repeat(101)}`)).statusCode).toBe(414);
    expect((await call('GET', '/api/suppliers/')).statusCode).toBe(404);
    expect((await call('POST', '/api/suppliers/', { name: 'x' })).statusCode).toBe(404);
  });
});

describe('list', () => {
  it("search 'gold' finds 'Contract Gold Supplier' and 'GOLDEN', not 'Silver'", async () => {
    for (const name of ['Contract Gold Supplier', 'GOLDEN', 'Silver']) await addSupplier(h.db, { name });
    const res = await call('GET', '/api/suppliers?search=gold');
    expect(res.statusCode).toBe(200);
    expect(names(res).sort()).toEqual(['Contract Gold Supplier', 'GOLDEN']);
    expect(Object.keys(res.json())).toEqual(['items', 'total', 'page', 'page_size']);
    expect(Object.keys(res.json().items[0])).toEqual(KEYS);
    expect(res.json().total).toBe(2);
  });

  it("search '%' matches only a name holding '%'", async () => {
    for (const name of ['100% Gold', 'Plain', 'a_b']) await addSupplier(h.db, { name });
    expect(names(await call('GET', '/api/suppliers?search=%25'))).toEqual(['100% Gold']);
    expect(names(await call('GET', '/api/suppliers?search=_'))).toEqual(['a_b']);
  });

  it('is_active=false lists only inactive', async () => {
    await addSupplier(h.db, { name: 'On' });
    await addSupplier(h.db, { name: 'Off', isActive: false });
    expect(names(await call('GET', '/api/suppliers?is_active=false'))).toEqual(['Off']);
    expect(names(await call('GET', '/api/suppliers?is_active=true'))).toEqual(['On']);
    expect(await call('GET', '/api/suppliers').then((r) => r.json().total)).toBe(2);
  });

  it('page 2 of 3 with page_size 2', async () => {
    for (let i = 1; i <= 5; i++) await addSupplier(h.db, { name: `S${i}`, createdAt: `2026-01-0${i}T00:00:00Z` });
    const res = await call('GET', '/api/suppliers?page=2&page_size=2');
    expect(names(res)).toEqual(['S3', 'S2']);
    expect(res.json()).toMatchObject({ total: 5, page: 2, page_size: 2 });
  });

  it('newest created_at first, id breaks ties', async () => {
    const at = '2026-02-01T00:00:00Z';
    const a = await addSupplier(h.db, { id: 'aaa', name: 'A', createdAt: at });
    const b = await addSupplier(h.db, { id: 'bbb', name: 'B', createdAt: at });
    const c = await addSupplier(h.db, { id: 'ccc', name: 'C', createdAt: '2026-03-01T00:00:00Z' });
    const ids = (await call('GET', '/api/suppliers')).json().items.map((i: { id: string }) => i.id);
    expect(ids).toEqual([c.id, b.id, a.id]);
  });

  it('page_size 201 → 422 less_than_equal', async () => {
    const res = await call('GET', '/api/suppliers?page_size=201');
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'less_than_equal', loc: ['query', 'page_size'] });
  });
});

describe('create', () => {
  it("201 with Python's keys and defaults (default_currency 'USD', is_active true)", async () => {
    const res = await call('POST', '/api/suppliers', { name: 'Acme' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(KEYS);
    expect(body).toMatchObject({ name: 'Acme', contact_name: null, phone: null, email: null, address: null, default_currency: 'USD', payment_terms: null, notes: null, is_active: true });
    expect(body.created_at).toEqual(expect.any(String));
  });

  it('is_active in the body is ignored: the supplier is created active', async () => {
    const res = await call('POST', '/api/suppliers', { name: 'Acme', is_active: false });
    expect([res.statusCode, res.json().is_active]).toEqual([201, true]);
  });

  it("name '' → 422 'String should have at least 1 character'", async () => {
    const res = await call('POST', '/api/suppliers', { name: '' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'string_too_short', msg: 'String should have at least 1 character', loc: ['body', 'name'] });
    expect(await h.db.select().from(suppliers)).toEqual([]);
  });

  it('one SUPPLIER_CREATED {name}', async () => {
    const id = (await call('POST', '/api/suppliers', { name: 'Acme', phone: '1' })).json().id;
    const ev = await events(INVENTORY_EVENT.SUPPLIER_CREATED, id);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ refType: 'supplier', payload: { name: 'Acme' } });
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});

describe('edit', () => {
  it('contact_name null clears it; name null is ignored', async () => {
    const s = await addSupplier(h.db, { name: 'Keep', contactName: 'Bob' });
    const res = await call('PATCH', `/api/suppliers/${s.id}`, { contact_name: null, name: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Keep', contact_name: null });
    expect((await events(INVENTORY_EVENT.SUPPLIER_UPDATED, s.id))[0]!.payload).toEqual({ changed: { contact_name: null } });
  });

  it('an empty body → 200, a SUPPLIER_UPDATED {changed: {}} row, updated_at unchanged', async () => {
    const s = await addSupplier(h.db);
    const res = await call('PATCH', `/api/suppliers/${s.id}`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().updated_at).toBe((await call('GET', `/api/suppliers/${s.id}`)).json().supplier.updated_at);
    const ev = await events(INVENTORY_EVENT.SUPPLIER_UPDATED, s.id);
    expect(ev.map((e) => e.payload)).toEqual([{ changed: {} }]);
    expect((await row(s.id)).updatedAt).toBe(s.updatedAt);
  });

  it('a changed value moves updated_at; the same value does not', async () => {
    const s = await addSupplier(h.db, { name: 'Same' });
    await call('PATCH', `/api/suppliers/${s.id}`, { name: 'Same' });
    expect((await row(s.id)).updatedAt).toBe(s.updatedAt);
    await call('PATCH', `/api/suppliers/${s.id}`, { name: 'Other' });
    const after = await row(s.id);
    expect(after.name).toBe('Other');
    expect(after.updatedAt).not.toBe(s.updatedAt);
  });

  it('payload values are real JSON: {is_active: false}, not \'False\'', async () => {
    const s = await addSupplier(h.db);
    await call('PATCH', `/api/suppliers/${s.id}`, { is_active: false });
    expect((await events(INVENTORY_EVENT.SUPPLIER_UPDATED, s.id))[0]!.payload).toEqual({ changed: { is_active: false } });
    expect((await call('PATCH', `/api/suppliers/${s.id}`, { is_active: 'no' })).statusCode).toBe(422);
  });

  it('deactivating with CASH 500.000 and GOLD K21 0.000 → 409 naming 1 balance', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'CASH', '', '500.000');
    await owe(s.id, 'GOLD', 'K21', '0.000');
    const before = (await ledgerRows(h.db)).length;
    const res = await call('PATCH', `/api/suppliers/${s.id}`, { is_active: false });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Cannot deactivate supplier with 1 non-zero balance(s). Settle outstanding debt first.' });
    expect((await row(s.id)).isActive).toBe(true);
    expect((await ledgerRows(h.db)).length).toBe(before);
  });

  it('deactivating with only zero rows → 200', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'GOLD', 'K21', '0.000');
    expect((await call('PATCH', `/api/suppliers/${s.id}`, { is_active: false })).statusCode).toBe(200);
    expect((await row(s.id)).isActive).toBe(false);
  });

  it('renaming an active supplier that owes needs no check', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'CASH', '', '5.000');
    const res = await call('PATCH', `/api/suppliers/${s.id}`, { name: 'Renamed' });
    expect([res.statusCode, res.json().name]).toEqual([200, 'Renamed']);
  });

  it('reactivating needs no check', async () => {
    const s = await addSupplier(h.db, { isActive: false });
    await owe(s.id, 'CASH', '', '5.000');
    const res = await call('PATCH', `/api/suppliers/${s.id}`, { is_active: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().is_active).toBe(true);
  });

  it('an unknown id → 404', async () => {
    const res = await call('PATCH', '/api/suppliers/nope', {});
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Supplier not found' });
  });
});

describe('delete', () => {
  it('204 with an empty body; is_active false; SUPPLIER_UPDATED {soft_delete: true}', async () => {
    const s = await addSupplier(h.db);
    const res = await call('DELETE', `/api/suppliers/${s.id}`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect((await row(s.id)).isActive).toBe(false);
    expect((await events(INVENTORY_EVENT.SUPPLIER_UPDATED, s.id)).map((e) => e.payload)).toEqual([{ soft_delete: true }]);
  });

  it('with a balance → 409, nothing written', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'GOLD', 'K18', '1.000');
    const before = (await ledgerRows(h.db)).length;
    const res = await call('DELETE', `/api/suppliers/${s.id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Cannot delete supplier with 1 non-zero balance(s)' });
    expect((await row(s.id)).isActive).toBe(true);
    expect((await ledgerRows(h.db)).length).toBe(before);
  });

  it('an unknown id → 404', async () => {
    expect((await call('DELETE', '/api/suppliers/nope')).statusCode).toBe(404);
  });
});

describe('detail', () => {
  it('balances hold only non-zero rows, karat null for CASH, ordered CASH then GOLD K18, K21', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'GOLD', 'K21', '2.500');
    await owe(s.id, 'GOLD', 'K22', '0.000');
    await owe(s.id, 'CASH', '', '500.000');
    await owe(s.id, 'GOLD', 'K18', '1.000');
    const res = await call('GET', `/api/suppliers/${s.id}`);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['supplier', 'balances', 'purchases', 'payments']);
    expect(res.json().balances).toEqual([
      { unit: 'CASH', karat: null, balance: '500.000' },
      { unit: 'GOLD', karat: 'K18', balance: '1.000' },
      { unit: 'GOLD', karat: 'K21', balance: '2.500' },
    ]);
  });

  it('purchases newest first with their items in the order sent; payments newest first', async () => {
    const s = await addSupplier(h.db);
    const old = await addPurchase(h.db, { supplierId: s.id, occurredAt: '2026-01-01T00:00:00Z' }, [{ itemKind: 'PURE_GOLD', weightGrams: '1.000', karat: 'K18' }]);
    const items = [3, 1, 2].map((q) => ({ itemKind: 'COIN' as const, quantity: q }));
    const recent = await addPurchase(h.db, { supplierId: s.id, occurredAt: '2026-02-01T00:00:00Z' }, items);
    const by = await firstUserId(h.db);
    const pay = (id: string, paidAt: string) => ({ id, supplierId: s.id, paidAt, unit: 'CASH' as const, amount: '10.000', paidByUserId: by });
    await h.db.insert(supplierPayments).values([pay('p-old', '2026-01-05T00:00:00Z'), pay('p-new', '2026-03-05T00:00:00Z')]);
    const body = (await call('GET', `/api/suppliers/${s.id}`)).json();
    expect(body.purchases.map((p: { id: string }) => p.id)).toEqual([recent.id, old.id]);
    expect(body.purchases[0].items.map((i: { quantity: number }) => i.quantity)).toEqual([3, 1, 2]);
    expect(Object.keys(body.purchases[0])).toEqual(['id', 'supplier_id', 'occurred_at', 'payment_mode', 'trade_markup_per_gram', 'total_cash_due', 'total_grams_due_by_karat', 'cash_paid_at_creation', 'grams_paid_at_creation_by_karat', 'notes', 'created_by_user_id', 'created_at', 'items']);
    expect(Object.keys(body.purchases[0].items[0])).toEqual(['id', 'item_kind', 'product_id', 'coin_type_id', 'ounce_type_id', 'lot_id', 'quantity', 'weight_grams', 'karat', 'unit_cost_usd', 'notes']);
    expect(body.payments.map((p: { id: string }) => p.id)).toEqual(['p-new', 'p-old']);
    expect(Object.keys(body.payments[0])).toEqual(['id', 'supplier_id', 'paid_at', 'unit', 'karat', 'amount', 'source_lot_ids', 'paid_by_user_id', 'notes']);
    expect(body.payments[0]).toMatchObject({ amount: '10.000', karat: null, source_lot_ids: null });
  });

  it('one readSnapshot of five reads, whatever the number of purchases', async () => {
    const s = await addSupplier(h.db);
    const reads = async () => snapshotSelects((await countQueries(() => call('GET', `/api/suppliers/${s.id}`))).texts);
    await addPurchase(h.db, { supplierId: s.id }, [{ itemKind: 'COIN', quantity: 1 }]);
    expect(await reads()).toBe(5);
    for (let i = 0; i < 4; i++) await addPurchase(h.db, { supplierId: s.id }, [{ itemKind: 'COIN', quantity: 1 }]);
    expect(await reads()).toBe(5);
  });

  it('an unknown id → 404', async () => {
    expect((await call('GET', '/api/suppliers/nope')).json()).toEqual({ detail: 'Supplier not found' });
    expect((await call('GET', '/api/suppliers/purchases')).statusCode).toBe(404);
  });
});

describe('locks', () => {
  it('PATCH holds the supplier FOR NO KEY UPDATE (held up on the inventory head)', async () => {
    const s = await addSupplier(h.db);
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: ReturnType<typeof call> | undefined;
    try {
      res = call('PATCH', `/api/suppliers/${s.id}`, { notes: 'x' });
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'suppliers', s.id);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(200);
  });

  it('two deactivations of one supplier queue (queued on suppliers): both 200; two SUPPLIER_UPDATED rows; updated_at after the second equals the first response\'s', async () => {
    const s = await addSupplier(h.db);
    const [a, b] = await race(h, 'suppliers', s.id, () => [call('PATCH', `/api/suppliers/${s.id}`, { is_active: false }), call('PATCH', `/api/suppliers/${s.id}`, { is_active: false })]);
    expect([a!.statusCode, b!.statusCode]).toEqual([200, 200]);
    expect(await events(INVENTORY_EVENT.SUPPLIER_UPDATED, s.id)).toHaveLength(2);
    const stamps = [a, b].map((r) => (r!.json() as { updated_at: string }).updated_at);
    expect(stamps[0]).toBe(stamps[1]);
  });
});
