import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listCustomers, lockCreditCustomer, openBalances } from '../../../src/core/ar.js';
import { customers } from '../../../src/db/schema.js';
import { adminCookie, harness, heldNoKeyUpdate, roleCookie, type Harness } from '../../helpers/app.js';
import { addArInvoice, addArReceipt, addCustomer } from '../../helpers/ar.js';
import { countQueries, issues } from '../../helpers/gl.js';

const BASE = '/api/accounting/ar';
let h: Harness;
let admin: string;
let accountant: string;
const call = (method: 'GET' | 'POST', url: string, payload?: unknown, cookie: string | null = accountant) =>
  h.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = (payload: unknown) => call('POST', '/customers', payload);
const balance = (id: string) => h.db.transaction(async (tx) => (await openBalances(tx, id)).get(id));
const limited = (limit: string | null, name = 'Acme') => addCustomer(h.db, { name, creditLimit: limit });
const credit = (id: string, add: string) => h.db.transaction((tx) => lockCreditCustomer(tx, id, add));

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
}, 30_000);
afterAll(() => h.close());

const ROUTES: Array<['GET' | 'POST', string]> = [
  ['GET', '/customers'], ['POST', '/customers'], ['GET', '/invoices'], ['POST', '/invoices'], ['POST', '/receipts'],
  ['GET', '/aging?as_of=2026-06-01'], ['GET', '/customers/x/statement?from=2026-06-01&until=2026-06-30'], ['GET', '/verify'],
];

describe('access', () => {
  it('no session → 401 "Not authenticated"', async () => {
    for (const [m, url] of ROUTES) {
      const res = await call(m, url, m === 'GET' ? undefined : { name: 'x' }, null);
      expect(res.statusCode, `${m} ${url}`).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
  });

  it('a cashier → 403 "Accounting access required"', async () => {
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    for (const [m, url] of ROUTES) {
      const res = await call(m, url, m === 'GET' ? undefined : { name: 'x' }, cashier);
      expect(res.statusCode, `${m} ${url}`).toBe(403);
      expect(res.json()).toEqual({ detail: 'Accounting access required' });
    }
  });

  it('an accountant and an admin → 200', async () => {
    for (const who of [accountant, admin]) {
      for (const [m, url] of ROUTES) {
        const status = (await call(m, url, m === 'GET' ? undefined : { name: 'x' }, who)).statusCode;
        // a POST with the stub body may fail validation (422), but never on access
        if (m === 'GET' || url === '/customers') expect(status, `${m} ${url}`).toBe(200);
        else expect([401, 403], `${m} ${url}`).not.toContain(status);
      }
    }
  });
});

describe('open balance', () => {
  it("one OPEN 100.00 invoice → '100.00'", async () => {
    const inv = await addArInvoice(h.db);
    expect(await balance(inv.customerId)).toBe('100.00');
  });

  it("an LBP invoice of 8,950,000 at 89,500 counts 100.00", async () => {
    const inv = await addArInvoice(h.db, { currency: 'LBP', subtotal: '8950000.00', total: '8950000.00', fxRate: '89500' });
    expect(await balance(inv.customerId)).toBe('100.00');
  });

  it('a USD receipt of 10.00 into LBP cash with 10.00 unapplied counts −10.00 (Python −0.00)', async () => {
    const r = await addArReceipt(h.db, { currency: 'USD', amount: '10.00', unappliedAmount: '10.00', fxRate: '89500' });
    expect(await balance(r.customerId)).toBe('-10.00');
  });

  it('an LBP receipt with 895000 unapplied at 89,500 counts −10.00; a zero rate divides as 1', async () => {
    const r = await addArReceipt(h.db, { currency: 'LBP', amount: '895000.00', unappliedAmount: '895000.00', fxRate: '89500' });
    expect(await balance(r.customerId)).toBe('-10.00');
    const z = await addArReceipt(h.db, { currency: 'LBP', amount: '5.00', unappliedAmount: '5.00', fxRate: '0' });
    expect(await balance(z.customerId)).toBe('-5.00');
  });

  it('PAID and VOID invoices count nothing; a PARTIAL one counts what is left', async () => {
    const c = await addCustomer(h.db);
    await addArInvoice(h.db, { customerId: c.id, status: 'PAID', amountPaid: '100.00' });
    await addArInvoice(h.db, { customerId: c.id, status: 'VOID' });
    expect(await balance(c.id)).toBeUndefined();
    await addArInvoice(h.db, { customerId: c.id, status: 'PARTIAL', amountPaid: '30.00' });
    expect(await balance(c.id)).toBe('70.00');
  });

  it('sums per customer then rounds once, half-even: three LBP invoices of 447.50 at 89,500 → 0.02', async () => {
    const c = await addCustomer(h.db);
    for (let i = 0; i < 3; i++) await addArInvoice(h.db, { customerId: c.id, currency: 'LBP', subtotal: '447.50', total: '447.50', fxRate: '89500' });
    expect(await balance(c.id)).toBe('0.02');
  });
});

describe('credit limit', () => {
  it("limit 150: +40 passes; +60 → 422 'Credit limit exceeded for Acme: balance 100.00 + 60.00 > limit 150.00'", async () => {
    const c = await limited('150.00');
    await addArInvoice(h.db, { customerId: c.id });
    expect((await credit(c.id, '40.00')).id).toBe(c.id);
    await expect(credit(c.id, '60.00')).rejects.toMatchObject({ status: 422, message: 'Credit limit exceeded for Acme: balance 100.00 + 60.00 > limit 150.00' });
  });

  it('exactly at the limit passes', async () => {
    const c = await limited('150.00');
    await addArInvoice(h.db, { customerId: c.id });
    await expect(credit(c.id, '50.00')).resolves.toBeDefined();
  });

  it('no limit → anything passes', async () => {
    const c = await limited(null);
    await addArInvoice(h.db, { customerId: c.id });
    await expect(credit(c.id, '999999999.00')).resolves.toBeDefined();
  });

  it('an unknown customer → 404 Customer not found', async () => {
    await expect(credit('nope', '1.00')).rejects.toMatchObject({ status: 404, message: 'Customer not found' });
  });

  it('holds the customer FOR NO KEY UPDATE', async () => {
    const c = await limited('150.00');
    await h.db.transaction(async (tx) => {
      await lockCreditCustomer(tx, c.id, '1.00');
      await heldNoKeyUpdate(h.url, 'customers', c.id);
    });
  });
});

describe('GET /customers', () => {
  it('keys in order; who owes first, then by name then id; credit_limit null or "150.00", open_balance "0.00" for none', async () => {
    const t = await harness();
    try {
      const a = await addCustomer(t.db, { id: 'b', name: 'Same', creditLimit: '150.00' });
      await addCustomer(t.db, { id: 'a', name: 'Same' });
      await addCustomer(t.db, { id: 'c', name: 'Aaa' });
      await addArInvoice(t.db, { customerId: a.id });
      const cookie = await roleCookie(t.app, t.db, 'ACCOUNTANT');
      const res = await t.app.inject({ method: 'GET', url: `${BASE}/customers`, headers: { cookie } });
      const items = (res.json() as { items: Array<Record<string, unknown>> }).items;
      expect(items.map((i) => i.id)).toEqual(['b', 'c', 'a']); // b owes, so it is never cut off by the 200 cap
      expect(Object.keys(items[0]!)).toEqual(['id', 'name', 'phone', 'email', 'currency', 'credit_limit', 'is_active', 'open_balance']);
      expect(items.map((i) => [i.credit_limit, i.open_balance])).toEqual([['150.00', '100.00'], [null, '0.00'], [null, '0.00']]);
    } finally {
      await t.close();
    }
  });

  it('a list of three customers runs 2 queries', async () => {
    for (let i = 0; i < 3; i++) await addArInvoice(h.db);
    const { texts, result } = await countQueries(() => listCustomers(h.db));
    expect(result.length).toBeGreaterThanOrEqual(3); // no search: everyone
    // BEGIN, SET TRANSACTION and COMMIT are not queries of ours
    expect(texts.filter((x) => /^\s*(select|with)/.test(x))).toHaveLength(2);
  });
});

describe('GET /customers search and cap (audit #12: every POS phone becomes a customer)', () => {
  it('?search= finds by name or by phone digits; ?limit caps the rows (default 200, at most 500)', async () => {
    const tag = `Zed${Date.now()}`;
    await addCustomer(h.db, { name: `${tag} Haddad`, phone: '+961 3 555 001', phoneKey: '03555001' });
    await addCustomer(h.db, { name: `${tag} Khoury`, phone: '03 222 002', phoneKey: '03222002' });
    const names = async (q: string) => ((await call('GET', `/customers?${q}`)).json() as { items: { name: string }[] }).items.map((i) => i.name);
    expect(await names(`search=${tag}`)).toEqual([`${tag} Haddad`, `${tag} Khoury`]);
    expect(await names(`search=${tag.toLowerCase()} kho`)).toEqual([`${tag} Khoury`]);
    expect(await names('search=035550')).toContain(`${tag} Haddad`);
    expect(await names(`search=${encodeURIComponent('+961 3 555 001')}`)).toContain(`${tag} Haddad`);
    expect(await names(`search=%20${tag}%20kho%20`)).toEqual([`${tag} Khoury`]);
    expect(await names(`search=${tag}&limit=1`)).toHaveLength(1);
    expect((await call('GET', '/customers?limit=501')).statusCode).toBe(422);
  });
});

describe('GET /customers paging (the opening-balances screen)', () => {
  type Page = { items: { id: string; name: string }[]; total: number };
  const read = async (q: string) => (await call('GET', `/customers${q}`)).json() as Page;

  it('page and page_size give { items, total }: two pages, nobody twice, the search counted', async () => {
    const tag = `Page${Date.now()}`;
    for (const n of ['A', 'B', 'C']) await addCustomer(h.db, { name: `${tag} ${n}` });
    const one = await read(`?search=${tag}&page=1&page_size=2`);
    const two = await read(`?search=${tag}&page=2&page_size=2`);
    expect(Object.keys(one)).toEqual(['items', 'total']);
    expect([one.items.map((i) => i.name), one.total]).toEqual([[`${tag} A`, `${tag} B`], 3]);
    expect([two.items.map((i) => i.name), two.total]).toEqual([[`${tag} C`], 3]);
    expect(await read(`?search=${tag}&page=9`)).toEqual({ items: [], total: 3 });
  });

  it('either parameter alone pages: page 1 and page_size 25 are the defaults; the bounds are 422', async () => {
    const tag = `Many${Date.now()}`;
    for (let n = 0; n < 26; n++) await addCustomer(h.db, { name: `${tag} ${String(n).padStart(2, '0')}` });
    const one = await read(`?search=${tag}&page=1`);
    expect([one.items.length, one.total]).toEqual([25, 26]);
    const three = await read(`?search=${tag}&page_size=3`);
    expect([three.items.map((i) => i.name), three.total]).toEqual([[`${tag} 00`, `${tag} 01`, `${tag} 02`], 26]);
    for (const q of ['?page=0', '?page_size=0', '?page_size=101']) expect((await call('GET', `/customers${q}`)).statusCode, q).toBe(422);
  });

  it('with neither parameter the answer is as before: { items } only, all of them up to the limit', async () => {
    const tag = `Plain${Date.now()}`;
    for (let n = 0; n < 26; n++) await addCustomer(h.db, { name: `${tag} ${n}` });
    const all = await read(`?search=${tag}`);
    expect(Object.keys(all)).toEqual(['items']);
    expect(all.items).toHaveLength(26);
  });
});

describe('POST /customers', () => {
  it("echoes credit_limit '500.00' for '500'; currency defaults to USD; name '' accepted", async () => {
    const res = await create({ name: '', credit_limit: '500' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: expect.any(String), name: '', phone: null, email: null, currency: 'USD', credit_limit: '500.00', is_active: true });
    expect(await h.db.select().from(customers)).toContainEqual(expect.objectContaining({ id: res.json().id, notes: null }));
  });

  it("currency 'EUR' → 422 Invalid currency 'EUR'", async () => {
    const res = await create({ name: 'x', currency: 'EUR' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "Invalid currency 'EUR'" });
  });

  it('credit_limit -5 → greater_than_equal; 1.001 → decimal_max_places; missing name → missing', async () => {
    expect(issues(await create({ name: 'x', credit_limit: -5 }))[0]).toMatchObject({ type: 'greater_than_equal', loc: ['body', 'credit_limit'] });
    expect(issues(await create({ name: 'x', credit_limit: '1.001' }))[0]).toMatchObject({ type: 'decimal_max_places', loc: ['body', 'credit_limit'] });
    expect(issues(await create({}))[0]).toMatchObject({ type: 'missing', loc: ['body', 'name'] });
  });

  it('a NUL in name → 422', async () => {
    expect((await create({ name: 'a\0b' })).statusCode).toBe(422);
  });
});
