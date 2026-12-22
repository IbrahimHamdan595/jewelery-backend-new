import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedChartOfAccounts } from '../../../src/core/coa.js';
import { reverseEntry, type PostedEntry } from '../../../src/core/gl.js';
import { postSale } from '../../../src/core/gl-postings.js';
import { XLSX_MEDIA_TYPE } from '../../../src/core/xlsx.js';
import { glAccounts, glEntrySequence, settings, taxCodes } from '../../../src/db/schema.js';
import { adminCookie, harness, roleCookie, type Harness } from '../../helpers/app.js';
import { addCustomer } from '../../helpers/ar.js';
import { accountingHarness, adminId, countQueries, issues, openPeriodRow, postManual, snapshotSelects, systemAccountId } from '../../helpers/gl.js';

const NOTE = 'Crisis-era 75/25 cash split — verify current MoF instructions; not enforced in GL.';
const KEYS = ['year', 'quarter', 'from', 'until', 'output_vat', 'input_vat', 'net_payable', 'direction', 'transactions', 'cash_split'];
const split = (cash_75: string, transfer_25: string) => ({ cash_75, transfer_25, bdl_account: '700361115', note: NOTE });

type Res = Awaited<ReturnType<Harness['app']['inject']>>;
const call = (h: Harness, cookie: string | null, method: 'GET' | 'POST', url: string, payload?: unknown): Promise<Res> =>
  h.app.inject({ method, url: `/api/accounting${url}`, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const autoPost = (h: Harness) => h.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
const standardId = async (h: Harness) => (await h.db.select({ id: taxCodes.id }).from(taxCodes).where(eq(taxCodes.code, 'STANDARD')))[0]!.id;
const rentBill = (date: string, amount: string, taxCodeId: string) => ({
  vendor_name: 'L', bill_date: date, tax_code_id: taxCodeId, lines: [{ description: 'r', expense_system_key: 'RENT_EXPENSE', amount }],
});

let h: Harness;
let admin: string;
let actor: string;
let standard: string;
const key: Record<string, string> = {};
const get = (url: string, cookie: string | null = admin) => call(h, cookie, 'GET', `/tax${url}`);
const ret = async (year: number, quarter: number) => {
  const res = await get(`/vat-return?year=${year}&quarter=${quarter}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Record<string, unknown> & { transactions: Array<Record<string, string>> };
};
const post = async (url: string, payload: unknown) => {
  const res = await call(h, admin, 'POST', url, payload);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Record<string, string>;
};
/** A MONEY line in USD: `[key or account id, debit, credit]`. */
const manual = (date: string, lines: Array<[string, string, string]>) =>
  postManual(h.db, actor, date, lines.map(([k, dr, cr]) => ({ accountId: key[k] ?? k, baseDebit: dr, moneyDebit: dr, baseCredit: cr, moneyCredit: cr })));

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  actor = await adminId(h.db);
  await autoPost(h);
  standard = await standardId(h);
  for (const k of ['CASH', 'CASH_LBP', 'BANK', 'SALES_REVENUE', 'RENT_EXPENSE', 'VAT_PAYABLE', 'VAT_RECEIVABLE', 'FX_GAIN', 'FX_LOSS']) key[k] = await systemAccountId(h.db, k);
  for (const m of [6, 8, 10, 11]) await openPeriodRow(h.db, 2026, m);
  await openPeriodRow(h.db, 2025, 8);
}, 30_000);
afterAll(() => h.close());

describe('the port of test_vat_return_nets_output_minus_input', () => {
  it("the return port: input 110.00 from a STANDARD bill on 1000.00 in June; output 200.00 from a manual entry DR CASH 200 / CR VAT_PAYABLE 200 / … → Q2 output '200.00', input '110.00', net '90.00' PAYABLE, 67.50 / 22.50; Q1 all '0.00', NIL", async () => {
    await post('/expenses/bills', rentBill('2026-06-03', '1000', standard));
    // C2: the stand-in sale carries a revenue line, or it would be a settlement and left out
    await manual('2026-06-10', [['CASH', '201.00', '0'], ['SALES_REVENUE', '0', '1.00'], ['VAT_PAYABLE', '0', '200.00']]);
    const q2 = await ret(2026, 2);
    expect(q2).toEqual({
      year: 2026, quarter: 2, from: '2026-04-01', until: '2026-06-30', output_vat: '200.00', input_vat: '110.00', net_payable: '90.00', direction: 'PAYABLE',
      transactions: [
        { entry_no: 'JE-20260603-001', date: '2026-06-03', source_type: 'VENDOR_BILL', kind: 'input', vat: '110.00' },
        { entry_no: 'JE-20260610-001', date: '2026-06-10', source_type: 'MANUAL', kind: 'output', vat: '200.00' },
      ],
      cash_split: split('67.50', '22.50'),
    });
    expect(Object.keys(q2)).toEqual(KEYS);
    expect(Object.keys(q2.transactions[0]!)).toEqual(['entry_no', 'date', 'source_type', 'kind', 'vat']);
    expect(await ret(2026, 1)).toEqual({
      year: 2026, quarter: 1, from: '2026-01-01', until: '2026-03-31', output_vat: '0.00', input_vat: '0.00', net_payable: '0.00', direction: 'NIL', transactions: [], cash_split: null,
    });
  });
});

describe('G8: VAT settlements are left out (open point 2)', () => {
  let baseline: unknown;
  let payment: PostedEntry;

  it("output 110.00 from an AR invoice, input 55.00 from a bill, then a 20.00 VAT payment DR VAT_PAYABLE / CR BANK in the same quarter → output '110.00', net '55.00', 41.25 / 13.75; no transaction row for the payment", async () => {
    const customer = await addCustomer(h.db);
    await post('/ar/invoices', { customer_id: customer.id, invoice_date: '2026-10-05', lines: [{ description: 'Ring', quantity: 1, unit_price: '1000.00' }], vat_percent: '11' });
    await post('/expenses/bills', rentBill('2026-10-06', '500', standard));
    payment = await manual('2026-10-20', [['VAT_PAYABLE', '20.00', '0'], ['BANK', '0', '20.00']]);
    const q4 = await ret(2026, 4);
    expect(q4).toEqual({
      year: 2026, quarter: 4, from: '2026-10-01', until: '2026-12-31', output_vat: '110.00', input_vat: '55.00', net_payable: '55.00', direction: 'PAYABLE',
      transactions: [
        { entry_no: 'JE-20261005-001', date: '2026-10-05', source_type: 'AR_INVOICE', kind: 'output', vat: '110.00' },
        { entry_no: 'JE-20261006-001', date: '2026-10-06', source_type: 'VENDOR_BILL', kind: 'input', vat: '55.00' },
      ],
      cash_split: split('41.25', '13.75'),
    });
    expect(q4.transactions.map((t) => t.entry_no)).not.toContain(payment.entry.entryNo);
    baseline = q4;
  });

  it('an offset entry DR VAT_PAYABLE 55 / CR VAT_RECEIVABLE 55 is left out', async () => {
    await manual('2026-11-02', [['VAT_PAYABLE', '55.00', '0'], ['VAT_RECEIVABLE', '0', '55.00']]);
    expect(await ret(2026, 4)).toEqual(baseline);
  });

  it('a refund received DR BANK / CR VAT_RECEIVABLE is left out', async () => {
    await manual('2026-11-03', [['BANK', '10.00', '0'], ['VAT_RECEIVABLE', '0', '10.00']]);
    expect(await ret(2026, 4)).toEqual(baseline);
  });

  it('reversing the VAT payment changes nothing', async () => {
    await h.db.transaction((tx) => reverseEntry(tx, { originalId: payment.entry.id, actorId: actor, entryDate: '2026-11-04' }));
    expect(await ret(2026, 4)).toEqual(baseline);
  });

  it('a VAT payment from a bank account created in Task 1 (no system key) is left out', async () => {
    const account = await post('/bank/accounts', { name: 'Fransabank', account_type: 'BANK' });
    const [gl] = await h.db.select().from(glAccounts).where(eq(glAccounts.id, account.gl_account_id!));
    expect(gl!.systemKey).toBeNull();
    await manual('2026-11-05', [['VAT_PAYABLE', '20.00', '0'], [gl!.id, '0', '20.00']]);
    expect(await ret(2026, 4)).toEqual(baseline);
  });

  it('a VAT payment with an FX line is left out', async () => {
    const lbp = (baseCredit: string, moneyCredit: string) => ({ accountId: key.CASH_LBP!, baseCredit, moneyCredit, currency: 'LBP', fxRate: '89500' });
    // paid in pounds: a gain when the pounds cost less than the dollars owed, a loss when more
    await postManual(h.db, actor, '2026-11-06', [{ accountId: key.VAT_PAYABLE!, baseDebit: '20.00', moneyDebit: '20.00' }, lbp('19.00', '1700500.00'), { accountId: key.FX_GAIN!, baseCredit: '1.00', moneyCredit: '1.00' }]);
    await postManual(h.db, actor, '2026-11-07', [{ accountId: key.VAT_PAYABLE!, baseDebit: '20.00', moneyDebit: '20.00' }, { accountId: key.FX_LOSS!, baseDebit: '1.00', moneyDebit: '1.00' }, lbp('21.00', '1879500.00')]);
    expect(await ret(2026, 4)).toEqual(baseline);
  });
});

describe('what counts', () => {
  it("a sale's VAT counts even though the sale has a cash line", async () => {
    const posted = await h.db.transaction((tx) =>
      postSale(tx, {
        id: 'SALE-VAT', orderNumber: 'ORD-VAT', createdAt: '2026-08-15T10:00:00Z', paymentMethod: 'CASH', subtotal: '100.00', discountAmount: '0.00', vatAmount: '11.00', totalUsd: '111.00',
        items: [{ karat: 'K18', weightGrams: '1.000', quantity: 1, makingCharge: '0.00', costBasisUsd: '5.00', stoneCostAtSale: null }],
      }, actor),
    );
    expect(await ret(2026, 3)).toEqual({
      year: 2026, quarter: 3, from: '2026-07-01', until: '2026-09-30', output_vat: '11.00', input_vat: '0.00', net_payable: '11.00', direction: 'PAYABLE',
      transactions: [{ entry_no: posted!.entry.entryNo, date: '2026-08-15', source_type: 'ORDER', kind: 'output', vat: '11.00' }],
      cash_split: split('8.25', '2.75'),
    });
  });

  it('transactions carry entry_no, date, source_type, kind, vat, by date then entry_no', async () => {
    const seq = (lastSeq: number) => h.db.insert(glEntrySequence).values({ dayKey: '20250810', lastSeq }).onConflictDoUpdate({ target: glEntrySequence.dayKey, set: { lastSeq } });
    // posted first but dated last
    await manual('2025-08-20', [['CASH', '111.00', '0'], ['SALES_REVENUE', '0', '100.00'], ['VAT_PAYABLE', '0', '11.00']]);
    // R9: one entry with an output line before an input line keeps its line order
    await seq(4);
    await manual('2025-08-10', [['VAT_PAYABLE', '0', '4.00'], ['VAT_RECEIVABLE', '7.00', '0'], ['SALES_REVENUE', '0', '3.00']]);
    // posted after JE-20250810-005 but numbered before it
    await seq(0);
    await manual('2025-08-10', [['RENT_EXPENSE', '50.00', '0'], ['VAT_RECEIVABLE', '5.50', '0'], ['CASH', '0', '55.50']]);
    const q3 = await ret(2025, 3);
    expect(q3.transactions).toEqual([
      { entry_no: 'JE-20250810-001', date: '2025-08-10', source_type: 'MANUAL', kind: 'input', vat: '5.50' },
      { entry_no: 'JE-20250810-005', date: '2025-08-10', source_type: 'MANUAL', kind: 'output', vat: '4.00' },
      { entry_no: 'JE-20250810-005', date: '2025-08-10', source_type: 'MANUAL', kind: 'input', vat: '7.00' },
      { entry_no: 'JE-20250820-001', date: '2025-08-20', source_type: 'MANUAL', kind: 'output', vat: '11.00' },
    ]);
    expect([q3.output_vat, q3.input_vat, q3.net_payable, q3.direction]).toEqual(['15.00', '12.50', '2.50', 'PAYABLE']);
  });

  it('one query for the lines', async () => {
    const { result, texts } = await countQueries(() => get('/vat-return?year=2026&quarter=4'));
    expect(result.statusCode).toBe(200);
    // the two VAT account ids, then every line of the quarter at once
    expect(snapshotSelects(texts)).toBe(2);
    expect(texts.filter((t) => t.includes('gl_journal_lines'))).toHaveLength(1);
  });
});

describe('the query and access', () => {
  it('format=xlsx → an Excel file', async () => {
    const res = await get('/vat-return?year=2026&quarter=2&format=xlsx');
    expect([res.statusCode, res.headers['content-type'], res.headers['content-disposition']]).toEqual([
      200, XLSX_MEDIA_TYPE, 'attachment; filename="vat-return-2026-Q2.xlsx"',
    ]);
  });

  it('quarter 5 → 422 less_than_equal', async () => {
    const res = await get('/vat-return?year=2026&quarter=5');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'less_than_equal', loc: ['query', 'quarter'], msg: 'Input should be less than or equal to 4', ctx: { le: 4 } })]);
  });

  it("year missing → 422 missing at ['query','year']", async () => {
    const res = await get('/vat-return?quarter=2');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'missing', loc: ['query', 'year'], msg: 'Field required' })]);
  });

  it('year 0 → 422', async () => {
    // Python: 500 from date(0, 4, 1)
    const res = await get('/vat-return?year=0&quarter=2');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'greater_than_equal', loc: ['query', 'year'], ctx: { ge: 1 } })]);
  });

  it('401 without a session, 403 for a cashier, 200 for an accountant', async () => {
    const url = '/vat-return?year=2026&quarter=2';
    const none = await get(url, null);
    expect([none.statusCode, none.json()]).toEqual([401, { detail: 'Not authenticated' }]);
    const denied = await get(url, await roleCookie(h.app, h.db, 'CASHIER'));
    expect([denied.statusCode, denied.json()]).toEqual([403, { detail: 'Accounting access required' }]);
    expect((await get(url, await roleCookie(h.app, h.db, 'ACCOUNTANT'))).statusCode).toBe(200);
  });

  it('a trailing slash → 404 on every route', async () => {
    for (const url of ['/vat-return/', '/vat-return/?year=2026&quarter=2']) expect((await get(url)).statusCode, url).toBe(404);
  });
});

describe('an empty chart, then the API port', () => {
  let e: Harness;
  let cookie: string;
  beforeAll(async () => {
    e = await harness(); // no chart and no tax codes
    cookie = await adminCookie(e.app);
    await autoPost(e);
  }, 30_000);
  afterAll(() => e.close());

  it("VAT accounts not seeded → 422 'GL system account VAT_PAYABLE not seeded'", async () => {
    // the return is built before the format is read (Python's order), so the xlsx asks the same
    for (const url of ['/tax/vat-return?year=2026&quarter=2', '/tax/vat-return?year=2026&quarter=2&format=xlsx']) {
      const res = await call(e, cookie, 'GET', url);
      expect([res.statusCode, res.json()], url).toEqual([422, { detail: 'GL system account VAT_PAYABLE not seeded' }]);
    }
  });

  it("the API port: seed codes, a STANDARD bill on 1000.00 → input '110.00', REFUNDABLE", async () => {
    await e.db.transaction((tx) => seedChartOfAccounts(tx));
    await openPeriodRow(e.db, 2026, 5);
    expect((await call(e, cookie, 'POST', '/tax/seed-codes')).json()).toEqual({ created: 3 });
    const codes = (await call(e, cookie, 'GET', '/tax/codes')).json() as { items: Array<{ id: string; code: string }> };
    const std = codes.items.find((c) => c.code === 'STANDARD')!;
    const bill = await call(e, cookie, 'POST', '/expenses/bills', rentBill('2026-05-03', '1000', std.id));
    expect(bill.statusCode, bill.body).toBe(200);
    const res = await call(e, cookie, 'GET', '/tax/vat-return?year=2026&quarter=2');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ input_vat: '110.00', output_vat: '0.00', net_payable: '-110.00', direction: 'REFUNDABLE', cash_split: null });
  });
});
