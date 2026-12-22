import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openBalances } from '../../../src/core/ar.js';
import { arInvoiceLines, arInvoices, glEntrySequence, settings } from '../../../src/db/schema.js';
import { adminCookie, harness, heldNoKeyUpdate, holdRowLock, race, roleCookie, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addArInvoice, addCustomer } from '../../helpers/ar.js';
import { glState, issues } from '../../helpers/gl.js';

const BASE = '/api/accounting/ar';
let h: Harness;
let accountant: string;
const send = (hd: Harness, cookie: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  hd.app.inject({ method, url: BASE + url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const post = (payload: unknown) => send(h, accountant, 'POST', '/invoices', payload);
const body = (customerId: string, over: Record<string, unknown> = {}) => ({
  customer_id: customerId, invoice_date: '2026-06-03', lines: [{ description: 'Ring', quantity: 2, unit_price: '100.00' }], vat_percent: '11', ...over,
});
const invoiceRows = () => h.db.select().from(arInvoices);
const balanceOf = (id: string) => h.db.transaction(async (tx) => (await openBalances(tx, id)).get(id));
/** gl_entry_sequence's row at `last_seq` 0: a FOR UPDATE on a missing row holds nothing (R9). */
const seedSequence = (dayKey: string) => h.db.insert(glEntrySequence).values({ dayKey, lastSeq: 0 }).onConflictDoUpdate({ target: glEntrySequence.dayKey, set: { lastSeq: 0 } });

beforeAll(async () => {
  h = await harness();
  await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
}, 30_000);
afterAll(() => h.close());

describe('POST /invoices', () => {
  it.each([1000, 1001])('%i lines are all stored (the line insert goes in chunks of 1000)', async (n) => {
    const c = await addCustomer(h.db);
    const res = await post(body(c.id, { invoice_date: '2026-09-09', vat_percent: '0', lines: Array.from({ length: n }, () => ({ quantity: 1, unit_price: '0.01' })) }));
    expect(res.statusCode).toBe(200);
    const id = (res.json() as { id: string }).id;
    expect(await h.db.select().from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, id))).toHaveLength(n);
    expect((res.json() as { total: string }).total).toBe((n / 100).toFixed(2));
  }, 30_000);

  it("customer → invoice 222.00 → {id, invoice_no 'AR-20260603-001', total '222.00', status 'OPEN'}; its line 2 × 100.00 = 200.00", async () => {
    const c = await addCustomer(h.db);
    const res = await post(body(c.id, { memo: 'goods' }));
    expect(res.statusCode).toBe(200);
    const out = res.json() as { id: string };
    expect(res.json()).toEqual({ id: out.id, invoice_no: 'AR-20260603-001', total: '222.00', status: 'OPEN' });
    expect(Object.keys(out)).toEqual(['id', 'invoice_no', 'total', 'status']);
    const [inv] = await h.db.select().from(arInvoices).where(eq(arInvoices.id, out.id));
    expect(inv).toMatchObject({ customerId: c.id, subtotal: '200.00', vatAmount: '22.00', amountPaid: '0.00', currency: 'USD', fxRate: '1.000000', memo: 'goods', glEntryId: null, dueDate: null });
    const lines = await h.db.select().from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, out.id));
    expect(lines).toMatchObject([{ description: 'Ring', quantity: 2, unitPrice: '100.00', lineTotal: '200.00' }]);
  });

  it("a line with only unit_price stores description '' and quantity 1", async () => {
    const c = await addCustomer(h.db);
    const res = await post(body(c.id, { invoice_date: '2026-06-05', vat_percent: '0', lines: [{ unit_price: '5.00' }] }));
    expect(res.statusCode).toBe(200);
    const lines = await h.db.select().from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, (res.json() as { id: string }).id));
    expect(lines).toMatchObject([{ description: '', quantity: 1, unitPrice: '5.00', lineTotal: '5.00' }]);
  });

  it('an LBP customer with no fx_rate gets the settings rate (89,500) on the invoice', async () => {
    await h.db.update(settings).set({ lbpExchangeRate: '89500.00' }).where(eq(settings.id, 'singleton'));
    const c = await addCustomer(h.db, { currency: 'LBP' });
    const res = await post(body(c.id, { invoice_date: '2026-06-04', vat_percent: '0', lines: [{ unit_price: '8950000.00' }] }));
    expect(res.statusCode).toBe(200);
    const [inv] = await h.db.select().from(arInvoices).where(eq(arInvoices.customerId, c.id));
    expect(inv).toMatchObject({ currency: 'LBP', fxRate: '89500.000000', total: '8950000.00' });
    expect(await balanceOf(c.id)).toBe('100.00');
  });

  it('a USD customer with fx_rate 89500 → 422; with the screen\'s "1.000000" → 200 (R7)', async () => {
    const c = await addCustomer(h.db);
    const bad = await post(body(c.id, { fx_rate: '89500' }));
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toEqual({ detail: 'fx_rate must be 1 for a USD invoice.' });
    expect((await post(body(c.id, { fx_rate: '1.000000' }))).statusCode).toBe(200);
  });

  it("unknown customer → 404 'Customer not found'", async () => {
    const res = await post(body('nope'));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Customer not found' });
  });

  it("lines [] → too_short with Python's message and ctx", async () => {
    const c = await addCustomer(h.db);
    expect(issues(await post(body(c.id, { lines: [] })))[0]).toMatchObject({
      type: 'too_short', loc: ['body', 'lines'], msg: 'List should have at least 1 item after validation, not 0', ctx: { field_type: 'List', min_length: 1, actual_length: 0 },
    });
  });

  it("quantity 0 → greater_than_equal; '2' → int_type; unit_price -5 → greater_than_equal; vat_percent 101 → less_than_equal", async () => {
    const c = await addCustomer(h.db);
    const line = (over: Record<string, unknown>) => [{ unit_price: '1.00', ...over }];
    expect(issues(await post(body(c.id, { lines: line({ quantity: 0 }) })))[0]).toMatchObject({ type: 'greater_than_equal', loc: ['body', 'lines', 0, 'quantity'] });
    expect(issues(await post(body(c.id, { lines: line({ quantity: '2' }) })))[0]).toMatchObject({ type: 'int_type', loc: ['body', 'lines', 0, 'quantity'] });
    expect(issues(await post(body(c.id, { lines: line({ unit_price: -5 }) })))[0]).toMatchObject({ type: 'greater_than_equal', loc: ['body', 'lines', 0, 'unit_price'] });
    expect(issues(await post(body(c.id, { vat_percent: 101 })))[0]).toMatchObject({ type: 'less_than_equal', loc: ['body', 'vat_percent'] });
  });

  it("invoice_date 2026-02-30 → Pydantic's date text", async () => {
    const c = await addCustomer(h.db);
    expect(issues(await post(body(c.id, { invoice_date: '2026-02-30' })))[0]).toMatchObject({
      type: 'date_from_datetime_parsing', loc: ['body', 'invoice_date'], msg: 'Input should be a valid date or datetime, day value is outside expected range',
    });
  });

  it('a NUL in customer_id, memo or a line description → 422 value_error; vat_percent 11.005 → decimal_max_places; nothing written', async () => {
    const c = await addCustomer(h.db);
    const before = (await invoiceRows()).length;
    for (const over of [{ customer_id: 'a\0b' }, { memo: 'a\0b' }, { lines: [{ description: 'a\0b', unit_price: '1.00' }] }]) {
      expect((await post(body(c.id, over))).statusCode, JSON.stringify(over)).toBe(422);
    }
    expect(issues(await post(body(c.id, { vat_percent: '11.005' })))[0]).toMatchObject({ type: 'decimal_max_places', loc: ['body', 'vat_percent'] });
    expect((await send(h, accountant, 'GET', '/invoices?customer_id=a%00b')).statusCode).toBe(422);
    expect(await invoiceRows()).toHaveLength(before);
  });

  it('10,923 lines (past one insert\'s 65,535 parameters) → 200 with every line stored', async () => {
    const c = await addCustomer(h.db);
    const res = await post(body(c.id, { invoice_date: '2026-09-09', vat_percent: '0', lines: Array.from({ length: 10_923 }, () => ({ unit_price: '1.00' })) }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ total: '10923.00' });
    const lines = await h.db.select({ id: arInvoiceLines.id }).from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, (res.json() as { id: string }).id));
    expect(lines).toHaveLength(10_923);
  }, 30_000);

  it('unit_price 9999999999999999.99 × 2 → 422 Invoice is too large: line_total …', async () => {
    const c = await addCustomer(h.db);
    const res = await post(body(c.id, { lines: [{ quantity: 2, unit_price: '9999999999999999.99' }] }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Invoice is too large: line_total 19999999999999999.98 is above 9999999999999999.99.' });
  });

  it("over the limit → 422 with Python's text; no invoice, no number taken (glState)", async () => {
    const c = await addCustomer(h.db, { name: 'Acme', creditLimit: '100.00' });
    const before = { gl: await glState(h.db), invoices: (await invoiceRows()).length };
    const res = await post(body(c.id, { invoice_date: '2026-07-01' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Credit limit exceeded for Acme: balance 0.00 + 222.00 > limit 100.00' });
    expect({ gl: await glState(h.db), invoices: (await invoiceRows()).length }).toEqual(before); // a guard: the rollback restores it whatever the order (R10)
  });

  it('deferred gap 2: a customer with a limit and nothing open reads balance 0.00', async () => {
    const c = await addCustomer(h.db, { name: 'Zed', creditLimit: '50.00' });
    const res = await post(body(c.id, { lines: [{ unit_price: '75.00' }], vat_percent: '0' }));
    expect(res.json()).toEqual({ detail: 'Credit limit exceeded for Zed: balance 0.00 + 75.00 > limit 50.00' });
  });

  it('deferred gap 1: an open invoice with fx_rate 0 does not break the balance (divides as 1, R14)', async () => {
    const c = await addCustomer(h.db);
    await addArInvoice(h.db, { customerId: c.id, currency: 'LBP', total: '5.00', subtotal: '5.00', fxRate: '0' });
    expect(await balanceOf(c.id)).toBe('5.00');
  });
});

describe('GET /invoices', () => {
  it('list: newest invoice_date first, then invoice_no; ?customer_id filters; ?customer_id= lists all; keys in order', async () => {
    const t = await harness();
    try {
      const cookie = await roleCookie(t.app, t.db, 'ACCOUNTANT');
      const a = await addCustomer(t.db);
      const b = await addCustomer(t.db);
      await addArInvoice(t.db, { id: 'i1', invoiceNo: 'AR-1', customerId: a.id, invoiceDate: '2026-06-01' });
      await addArInvoice(t.db, { id: 'i2', invoiceNo: 'AR-2', customerId: a.id, invoiceDate: '2026-06-02' });
      await addArInvoice(t.db, { id: 'i3', invoiceNo: 'AR-3', customerId: b.id, invoiceDate: '2026-06-02' });
      const ids = async (q: string) => ((await send(t, cookie, 'GET', `/invoices${q}`)).json() as { items: Array<{ id: string }> }).items.map((i) => i.id);
      expect(await ids('')).toEqual(['i3', 'i2', 'i1']);
      expect(await ids('?customer_id=')).toEqual(['i3', 'i2', 'i1']);
      expect(await ids(`?customer_id=${a.id}`)).toEqual(['i2', 'i1']);
      const first = ((await send(t, cookie, 'GET', '/invoices')).json() as { items: Array<Record<string, unknown>> }).items[0]!;
      expect(Object.keys(first)).toEqual(['id', 'invoice_no', 'customer_id', 'invoice_date', 'currency', 'total', 'amount_paid', 'status']);
      expect(first).toMatchObject({ currency: 'USD', total: '100.00', amount_paid: '0.00', status: 'OPEN', invoice_date: '2026-06-02' });
    } finally {
      await t.close();
    }
  });
});

describe('GET /invoices currency', () => {
  it("an LBP invoice lists currency 'LBP'", async () => {
    const c = await addCustomer(h.db, { currency: 'LBP' });
    const i = await addArInvoice(h.db, { customerId: c.id, currency: 'LBP', fxRate: '89500', total: '8950000.00', subtotal: '8950000.00' });
    const items = ((await send(h, accountant, 'GET', `/invoices?customer_id=${c.id}`)).json() as { items: Array<{ id: string; currency: string }> }).items;
    expect(items.find((x) => x.id === i.id)!.currency).toBe('LBP');
  });
});

describe('concurrency', () => {
  it("two invoices of 60 against a limit of 100 at once → one 200, one 422 'balance 60.00 + 60.00 > limit 100.00'", async () => {
    const c = await addCustomer(h.db, { name: 'Acme', creditLimit: '100.00' });
    const one = () => post(body(c.id, { invoice_date: '2026-08-01', vat_percent: '0', lines: [{ unit_price: '60.00' }] }));
    const res = await race(h, 'customers', c.id, () => [one(), one()]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 422]);
    expect(res.find((r) => r.statusCode === 422)!.json()).toEqual({ detail: 'Credit limit exceeded for Acme: balance 60.00 + 60.00 > limit 100.00' });
    expect((await invoiceRows()).filter((i) => i.customerId === c.id)).toHaveLength(1);
    expect(await balanceOf(c.id)).toBe('60.00');
  });

  it('holds the customer FOR NO KEY UPDATE while it waits on the number sequence', async () => {
    const c = await addCustomer(h.db);
    await seedSequence('AR20261203');
    const hold = await holdRowLock(h.url, 'gl_entry_sequence', 'AR20261203');
    let pending: ReturnType<typeof post> | undefined;
    try {
      pending = post(body(c.id, { invoice_date: '2026-12-03' }));
      await waitForLockWaiters(h.url, 1, 'gl_entry_sequence');
      await heldNoKeyUpdate(h.url, 'customers', c.id);
    } finally {
      await hold.release();
    }
    expect((await pending).statusCode).toBe(200);
  });

  it("two customers' invoices on one day at once → AR-…-001 and -002", async () => {
    await seedSequence('AR20261204'); // its own day: the lock-mode test's invoice already holds AR-20261203-001
    const [a, b] = [await addCustomer(h.db), await addCustomer(h.db)];
    const res = await race(h, 'gl_entry_sequence', 'AR20261204', () => [a, b].map((c) => post(body(c.id, { invoice_date: '2026-12-04' }))));
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(res.map((r) => (r.json() as { invoice_no: string }).invoice_no).sort()).toEqual(['AR-20261204-001', 'AR-20261204-002']);
    const [seq] = await h.db.select().from(glEntrySequence).where(eq(glEntrySequence.dayKey, 'AR20261204'));
    expect(seq!.lastSeq).toBe(2);
  });
});
