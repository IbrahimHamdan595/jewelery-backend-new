import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arAging, openBalances, verifyArControl } from '../../../src/core/ar.js';
import { Dec } from '../../../src/core/money.js';
import { arInvoices, settings } from '../../../src/db/schema.js';
import { adminCookie, harness, roleCookie, type Harness } from '../../helpers/app.js';
import { addArInvoice, addArReceipt, addCustomer } from '../../helpers/ar.js';
import { fakePdf } from '../../helpers/pdf.js';
import { accountingHarness, countQueries, issues, openPeriodRow } from '../../helpers/gl.js';

const BASE = '/api/accounting/ar';
let h: Harness; // direct inserts, no GL
let g: Harness; // the chart, auto-posting on
let accountant: string;
let gAccountant: string;
const get = (url: string, cookie = accountant, app = h.app) => app.inject({ method: 'GET', url: BASE + url, headers: { cookie } });
const aging = (asOf: string, customerId?: string) => get(`/aging?as_of=${asOf}${customerId ? `&customer_id=${customerId}` : ''}`);
const stmt = (id: string, q: string) => get(`/customers/${id}/statement?${q}`);
const NOV = 'from=2026-11-01&until=2026-12-31';
const ZERO = { '0_30': '0.00', '31_60': '0.00', '61_90': '0.00', '90_plus': '0.00' };
const bucketsOf = (v: Partial<typeof ZERO>) => ({ ...ZERO, ...v });
const inv = (customerId: string, date: string, total: string, over: Record<string, unknown> = {}) =>
  addArInvoice(h.db, { customerId, invoiceDate: date, total, subtotal: total, ...over });
const pay = (invoiceId: string | null, customerId: string, date: string, amount: string, over: Record<string, unknown> = {}) =>
  addArReceipt(h.db, { customerId, receiptDate: date, amount, ...(invoiceId ? {} : { unappliedAmount: amount }), ...over }, invoiceId ? [{ invoiceId, amount }] : []);

beforeAll(async () => {
  h = await harness({}, { pdf: fakePdf() });
  await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  g = await accountingHarness();
  await adminCookie(g.app);
  gAccountant = await roleCookie(g.app, g.db, 'ACCOUNTANT');
  await g.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
  for (const [y, m] of [[2026, 5], [2026, 6], [2026, 11], [2026, 12]] as const) await openPeriodRow(g.db, y, m);
}, 60_000);
afterAll(async () => {
  await g.close();
  await h.close();
});

describe('aging', () => {
  it('invoice 2026-04-26 of 100.00, as of 2026-06-05 → 31_60 100.00, grand 100.00', async () => {
    const c = await addCustomer(h.db);
    await inv(c.id, '2026-04-26', '100.00');
    const res = await aging('2026-06-05', c.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      as_of: '2026-06-05', totals: bucketsOf({ '31_60': '100.00' }), by_customer: { [c.id]: bucketsOf({ '31_60': '100.00' }) }, grand_total: '100.00',
    });
    expect(Object.keys(res.json().totals)).toEqual(['0_30', '31_60', '61_90', '90_plus']);
  });

  it('30 → 0_30, 31 → 31_60, 90 → 61_90, 91 → 90_plus', async () => {
    const c = await addCustomer(h.db);
    for (const d of ['2026-05-31', '2026-05-30', '2026-04-01', '2026-03-31']) await inv(c.id, d, '10.00');
    expect((await aging('2026-06-30', c.id)).json().totals).toEqual({ '0_30': '10.00', '31_60': '10.00', '61_90': '10.00', '90_plus': '10.00' });
  });

  it('an invoice dated after as_of is not counted', async () => {
    const c = await addCustomer(h.db);
    await inv(c.id, '2026-07-01', '100.00');
    expect((await aging('2026-06-30', c.id)).json()).toMatchObject({ totals: ZERO, by_customer: {}, grand_total: '0.00' });
  });

  it('a payment dated after as_of is not deducted: invoice 200 on 11-01, 50 paid on 11-05 → as of 11-03 owed 200.00, as of 11-05 150.00', async () => {
    const c = await addCustomer(h.db);
    const i = await inv(c.id, '2026-11-01', '200.00');
    await pay(i.id, c.id, '2026-11-05', '50.00');
    expect((await aging('2026-11-03', c.id)).json().grand_total).toBe('200.00');
    expect((await aging('2026-11-05', c.id)).json().grand_total).toBe('150.00');
  });

  it('several invoices with allocations on both sides of as_of: only receipts dated on or before it reduce what is owed', async () => {
    const c = await addCustomer(h.db);
    const a = await inv(c.id, '2026-11-01', '200.00');
    await pay(a.id, c.id, '2026-11-02', '30.00');
    await pay(a.id, c.id, '2026-11-04', '20.00');
    await pay(a.id, c.id, '2026-11-06', '50.00');
    const b = await inv(c.id, '2026-09-01', '100.00');
    await pay(b.id, c.id, '2026-11-03', '100.00');
    await inv(c.id, '2026-10-10', '40.00');
    await inv(c.id, '2026-11-08', '999.00');
    // as of 11-05: a owes 150 (0_30), b is paid, 40 owed from 10-10 (0_30); the 11-08 invoice is not counted
    expect((await aging('2026-11-05', c.id)).json()).toMatchObject({ totals: bucketsOf({ '0_30': '190.00' }), grand_total: '190.00' });
    // as of 11-10: a owes 100, 999 (0_30), 40 from 10-10 (31_60)
    expect((await aging('2026-11-10', c.id)).json()).toMatchObject({ totals: bucketsOf({ '0_30': '1099.00', '31_60': '40.00' }), grand_total: '1139.00' });
  });

  it('an invoice PAID today but open on as_of counts', async () => {
    const c = await addCustomer(h.db);
    const i = await inv(c.id, '2026-11-01', '100.00', { status: 'PAID', amountPaid: '100.00' });
    await pay(i.id, c.id, '2026-11-20', '100.00');
    expect((await aging('2026-11-10', c.id)).json()).toMatchObject({ totals: bucketsOf({ '0_30': '100.00' }), grand_total: '100.00' });
    expect((await aging('2026-11-20', c.id)).json().grand_total).toBe('0.00');
  });

  it('VOID never counts', async () => {
    const c = await addCustomer(h.db);
    await inv(c.id, '2026-11-01', '100.00', { status: 'VOID' });
    expect((await aging('2026-11-10', c.id)).json().grand_total).toBe('0.00');
  });

  it('LBP 8,950,000 at 89,500 → 100.00 in its bucket and in by_customer', async () => {
    const c = await addCustomer(h.db, { currency: 'LBP' });
    await inv(c.id, '2026-11-01', '8950000.00', { currency: 'LBP', fxRate: '89500' });
    expect((await aging('2026-11-10', c.id)).json()).toMatchObject({ totals: bucketsOf({ '0_30': '100.00' }), by_customer: { [c.id]: bucketsOf({ '0_30': '100.00' }) } });
  });

  it('three buckets with half cents round each bucket and the grand total from the unrounded sums', async () => {
    const c = await addCustomer(h.db, { currency: 'LBP' });
    for (const d of ['2026-06-01', '2026-04-20', '2026-03-20']) await inv(c.id, d, '1342.50', { currency: 'LBP', fxRate: '89500' }); // 0.015 each → '0.02' (half-even)
    const out = (await aging('2026-06-10', c.id)).json();
    expect(out.totals).toEqual(bucketsOf({ '0_30': '0.02', '31_60': '0.02', '61_90': '0.02' }));
    expect(out.grand_total).toBe('0.04'); // 0.045 → 0.04, not the 0.06 of the rounded buckets
  });

  it("three LBP invoices of 447.50 at 89,500 in 0_30, 31_60 and 61_90 → each '0.00', grand_total '0.02'", async () => {
    const c = await addCustomer(h.db, { currency: 'LBP' });
    for (const d of ['2026-06-01', '2026-04-20', '2026-03-20']) await inv(c.id, d, '447.50', { currency: 'LBP', fxRate: '89500' });
    const out = (await aging('2026-06-10', c.id)).json();
    expect(out.totals).toEqual(ZERO);
    expect(out.grand_total).toBe('0.02');
  });

  it('?customer_id= filters; as_of missing → missing; 2026-13-01 → Pydantic\'s text', async () => {
    const a = await addCustomer(h.db);
    const b = await addCustomer(h.db);
    await inv(a.id, '2026-11-01', '10.00');
    await inv(b.id, '2026-11-01', '20.00');
    expect(Object.keys((await aging('2026-11-10', a.id)).json().by_customer)).toEqual([a.id]);
    expect(Object.keys((await get('/aging?as_of=2026-11-10&customer_id=')).json().by_customer)).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(issues(await get('/aging'))[0]).toMatchObject({ type: 'missing', loc: ['query', 'as_of'], msg: 'Field required' });
    expect(issues(await aging('2026-13-01'))[0]).toMatchObject({
      type: 'date_from_datetime_parsing', loc: ['query', 'as_of'], msg: 'Input should be a valid date or datetime, month value is outside expected range of 1-12',
    });
  });

  it('aging runs 1 query', async () => {
    const c = await addCustomer(h.db);
    await inv(c.id, '2026-11-01', '10.00');
    await inv(c.id, '2026-11-02', '10.00');
    const { texts } = await countQueries(() => arAging(h.db, '2026-11-10'));
    expect(texts).toHaveLength(1);
  });
});

describe('openBalances', () => {
  it('with a customer id, only that customer is in the map', async () => {
    const a = await addCustomer(h.db);
    const b = await addCustomer(h.db);
    await inv(a.id, '2026-11-01', '10.00');
    await inv(b.id, '2026-11-01', '20.00');
    expect([...(await h.db.transaction((tx) => openBalances(tx, a.id))).entries()]).toEqual([[a.id, '10.00']]);
    const all = await h.db.transaction((tx) => openBalances(tx));
    expect([all.get(a.id), all.get(b.id)]).toEqual(['10.00', '20.00']);
  });
});

describe('statement', () => {
  async function november() {
    const c = await addCustomer(h.db);
    const old = await inv(c.id, '2026-10-05', '400.00');
    await h.db.update(arInvoices).set({ status: 'PARTIAL', amountPaid: '100.00' }).where(eq(arInvoices.id, old.id));
    await pay(old.id, c.id, '2026-10-20', '100.00'); // owed 300.00 before November
    await inv(c.id, '2026-11-02', '200.00', { invoiceNo: 'AR-S-1' });
    await pay(null, c.id, '2026-11-10', '50.00', { receiptNo: 'RC-S-1' });
    await inv(c.id, '2026-11-20', '222.00', { invoiceNo: 'AR-S-2' });
    await pay(null, c.id, '2026-12-01', '400.00', { receiptNo: 'RC-S-2' });
    await pay(null, c.id, '2026-12-05', '50.00', { receiptNo: 'RC-S-3' });
    return c;
  }

  it("owed 300 before November; November–December statement → opening_balance '300.00', balances 500.00, 450.00, 672.00, 272.00, 222.00, closing '222.00' = the customer list's open balance", async () => {
    const c = await november();
    const res = await stmt(c.id, NOV);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['customer_id', 'from', 'until', 'currency', 'opening_balance', 'events', 'closing_balance']);
    expect(body).toMatchObject({ customer_id: c.id, from: '2026-11-01', until: '2026-12-31', currency: 'USD', opening_balance: '300.00', closing_balance: '222.00' });
    expect(body.events).toEqual([
      { date: '2026-11-02', kind: 'invoice', ref: 'AR-S-1', debit: '200.00', credit: '0.00', balance: '500.00' },
      { date: '2026-11-10', kind: 'receipt', ref: 'RC-S-1', debit: '0.00', credit: '50.00', balance: '450.00' },
      { date: '2026-11-20', kind: 'invoice', ref: 'AR-S-2', debit: '222.00', credit: '0.00', balance: '672.00' },
      { date: '2026-12-01', kind: 'receipt', ref: 'RC-S-2', debit: '0.00', credit: '400.00', balance: '272.00' },
      { date: '2026-12-05', kind: 'receipt', ref: 'RC-S-3', debit: '0.00', credit: '50.00', balance: '222.00' },
    ]);
    expect((await h.db.transaction((tx) => openBalances(tx, c.id))).get(c.id)).toBe('222.00');
  });

  it('the LBP customer\'s statement is in LBP by default and ?currency=USD shows its USD invoices only', async () => {
    const c = await addCustomer(h.db, { currency: 'LBP' });
    await inv(c.id, '2026-11-02', '8950000.00', { currency: 'LBP', fxRate: '89500', invoiceNo: 'AR-L-1' });
    await inv(c.id, '2026-11-03', '30.00', { invoiceNo: 'AR-U-1' });
    const lbp = (await stmt(c.id, NOV)).json();
    expect(lbp).toMatchObject({ currency: 'LBP', opening_balance: '0.00', closing_balance: '8950000.00' });
    expect(lbp.events.map((e: { ref: string }) => e.ref)).toEqual(['AR-L-1']);
    const usd = (await stmt(c.id, `${NOV}&currency=USD`)).json();
    expect(usd).toMatchObject({ currency: 'USD', closing_balance: '30.00' });
    expect(usd.events.map((e: { ref: string }) => e.ref)).toEqual(['AR-U-1']);
    expect((await stmt(c.id, `${NOV}&currency=LBP`)).json()).toEqual(lbp);
    expect((await stmt(c.id, `${NOV}&currency=EUR`)).json()).toEqual({ detail: "Invalid currency 'EUR'" });
  });

  it('same-day invoice and receipt: invoice first; same-day invoices by number', async () => {
    const c = await addCustomer(h.db);
    await pay(null, c.id, '2026-11-05', '10.00', { receiptNo: 'RC-A' });
    await inv(c.id, '2026-11-05', '10.00', { invoiceNo: 'AR-B' });
    await inv(c.id, '2026-11-05', '10.00', { invoiceNo: 'AR-A' });
    expect((await stmt(c.id, NOV)).json().events.map((e: { ref: string }) => e.ref)).toEqual(['AR-A', 'AR-B', 'RC-A']);
  });

  it('events sort by date first, then kind, then ref: a later receipt whose number sorts before the invoice number stays after it', async () => {
    const c = await addCustomer(h.db);
    await inv(c.id, '2026-11-05', '10.00', { invoiceNo: 'ZZ-INV' });
    await pay(null, c.id, '2026-11-10', '4.00', { receiptNo: 'AA-RC' });
    await inv(c.id, '2026-11-12', '10.00', { invoiceNo: 'MM-INV' });
    expect((await stmt(c.id, NOV)).json().events.map((e: { ref: string }) => e.ref)).toEqual(['ZZ-INV', 'AA-RC', 'MM-INV']);
  });

  it('VOID invoices are left out', async () => {
    const c = await addCustomer(h.db);
    await inv(c.id, '2026-10-05', '70.00', { status: 'VOID' });
    await inv(c.id, '2026-11-05', '10.00', { status: 'VOID' });
    expect((await stmt(c.id, NOV)).json()).toMatchObject({ opening_balance: '0.00', events: [], closing_balance: '0.00' });
  });

  it("unknown customer → 200 {opening_balance '0.00', currency 'USD', events [], closing_balance '0.00'}", async () => {
    const res = await stmt('nobody', NOV);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ customer_id: 'nobody', from: '2026-11-01', until: '2026-12-31', currency: 'USD', opening_balance: '0.00', events: [], closing_balance: '0.00' });
  });

  it('format=pdf → a PDF download, format=xlsx → JSON', async () => {
    const c = await addCustomer(h.db);
    const pdf = await stmt(c.id, `${NOV}&format=pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const xlsx = await stmt(c.id, `${NOV}&format=xlsx&lang=ar`);
    expect(xlsx.statusCode).toBe(200);
    expect(xlsx.json()).toMatchObject({ customer_id: c.id });
  });

  it('a NUL in the aging customer_id or the statement lang → 422 value_error', async () => {
    expect((await get('/aging?as_of=2026-11-10&customer_id=a%00b')).statusCode).toBe(422);
    expect((await stmt('x', `${NOV}&lang=a%00b`)).statusCode).toBe(422);
  });

  it('until missing → missing', async () => {
    expect(issues(await stmt('x', 'from=2026-11-01'))[0]).toMatchObject({ type: 'missing', loc: ['query', 'until'] });
  });

  it('a NUL in :customer_id → 422; 101 characters → 414', async () => {
    expect((await stmt('a%00b', NOV)).statusCode).toBe(422);
    const long = await stmt('x'.repeat(101), NOV);
    expect(long.statusCode).toBe(414);
    expect(long.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
  });
});

describe('verify', () => {
  const post = (url: string, payload: object) => g.app.inject({ method: 'POST', url: BASE + url, headers: { cookie: gAccountant }, payload });
  const verify = async () => (await get('/verify', gAccountant, g.app)).json();

  it("customer → invoice 222.00 → receipt 222.00 → verify {gl_ar_balance '0.00', subledger_balance '0.00', matches true}", async () => {
    const c = (await post('/customers', { name: 'V1' })).json() as { id: string };
    expect((await post('/invoices', { customer_id: c.id, invoice_date: '2026-06-05', vat_percent: '11', lines: [{ quantity: 1, unit_price: '200.00' }] })).statusCode).toBe(200);
    expect(await verify()).toEqual({ gl_ar_balance: '222.00', subledger_balance: '222.00', matches: true });
    expect((await post('/receipts', { customer_id: c.id, receipt_date: '2026-06-06', amount: '222.00' })).statusCode).toBe(200);
    expect(await verify()).toEqual({ gl_ar_balance: '0.00', subledger_balance: '0.00', matches: true });
  });

  it('after an LBP receipt at a moved rate and a USD overpayment into LBP cash → matches true', async () => {
    const lbp = (await post('/customers', { name: 'V2', currency: 'LBP' })).json() as { id: string };
    const usd = (await post('/customers', { name: 'V3' })).json() as { id: string };
    await post('/invoices', { customer_id: lbp.id, invoice_date: '2026-06-05', fx_rate: '89500', lines: [{ quantity: 1, unit_price: '8950000.00' }] });
    const r1 = await post('/receipts', { customer_id: lbp.id, receipt_date: '2026-06-06', amount: '8950000.00', currency: 'LBP', payment_system_key: 'CASH_LBP', fx_rate: '92000' });
    expect(r1.statusCode).toBe(200);
    const r2 = await post('/receipts', { customer_id: usd.id, receipt_date: '2026-06-07', amount: '50.00', payment_system_key: 'CASH_LBP', fx_rate: '92000' });
    expect(r2.statusCode).toBe(200);
    expect(await verify()).toEqual({ gl_ar_balance: '-50.00', subledger_balance: '-50.00', matches: true });
  });

  it("an LBP invoice of 447.50 at 89,500, posted → open_balance '0.00' and verify matches", async () => {
    const c = (await post('/customers', { name: 'V4', currency: 'LBP' })).json() as { id: string };
    const before = await verify();
    const res = await post('/invoices', { customer_id: c.id, invoice_date: '2026-06-08', fx_rate: '89500', lines: [{ quantity: 1, unit_price: '447.50' }] });
    expect(res.statusCode).toBe(200);
    const list = (await get('/customers', gAccountant, g.app)).json().items as Array<{ id: string; open_balance: string }>;
    expect(list.find((x) => x.id === c.id)!.open_balance).toBe('0.00');
    expect(await verify()).toEqual(before);
    expect(before.matches).toBe(true);
  });

  it("no AR account → gl_ar_balance '0.00'", async () => {
    const before = (await verifyArControl(h.db)).subledger_balance;
    const c = await addCustomer(h.db);
    await inv(c.id, '2026-11-01', '12.34');
    const out = await verifyArControl(h.db);
    expect(out.gl_ar_balance).toBe('0.00');
    // the subledger moves by exactly what this test opened, whatever the earlier tests left; there is no AR account to match
    expect(out).toMatchObject({ subledger_balance: new Dec(before).plus('12.34').toFixed(2), matches: false });
  });

  it('verify runs 2 queries', async () => {
    const { texts } = await countQueries(() => verifyArControl(g.db));
    expect(texts.filter((x) => /^\s*(select|with)/.test(x))).toHaveLength(2);
  });
});
