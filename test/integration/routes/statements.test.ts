import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { buybackLines } from '../../../src/core/gl-postings.js';
import { newId } from '../../../src/core/ids.js';
import { bankAccounts, glAccounts } from '../../../src/db/schema.js';
import { readXlsx } from '../../../tools/record/contract-types.js';
import { adminCookie, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, issues, openPeriodRow, postManual } from '../../helpers/gl.js';
import { fakePdf } from '../../helpers/pdf.js';

const KEYS = [
  'CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'CREDIT_CARD_CLEARING', 'SALES_REVENUE', 'VAT_PAYABLE', 'METAL_COGS', 'STONE_COGS',
  'STONE_INVENTORY', 'METAL_INVENTORY', 'METAL_CLEARING', 'RENT_EXPENSE', 'OPENING_BALANCE_EQUITY',
] as const;
type Key = (typeof KEYS)[number];

let h: Harness;
let admin: string;
let accountant: string;
let cashier: string;
let actor: string;
let ids: Record<Key, string>;

const BASE = '/api/accounting/statements';
const Q1 = 'start=2026-01-01&end=2026-03-31';
const JUNE = 'start=2026-06-01&end=2026-06-30';
const get = (url: string, cookie: string | null = accountant) => h.app.inject({ method: 'GET', url: BASE + url, headers: cookie ? { cookie } : {} });
const post = (date: string, lines: GlLineIn[]) => postManual(h.db, actor, date, lines);
const usd = (key: Key, debit = '0', credit = '0'): GlLineIn => ({ accountId: ids[key], baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
const lbpIn = (key: Key, lbp: string, base: string): GlLineIn => ({ accountId: ids[key], currency: 'LBP', fxRate: '89500', moneyDebit: lbp, baseDebit: base });
const k21 = (key: Key, debit: string, credit: string, gDebit: string, gCredit: string): GlLineIn => ({
  ...usd(key, debit, credit), metalDebitGrams: gDebit, metalCreditGrams: gCredit, karat: 'K21',
});
const sheetsOf = async (url: string) => (await readXlsx((await get(url)).rawPayload)).sheets;
const num = (s: string): number => Number(s);

const ALL = [
  `/income-statement?${Q1}`,
  '/balance-sheet?as_of=2026-03-31',
  `/cash-flow?${Q1}`,
];
let cashId: string;
let arabicId: string;
const ACCOUNT = () => `/account-statement?account_id=${cashId}&${Q1}`;

beforeAll(async () => {
  h = await accountingHarness({}, { pdf: fakePdf() });
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  cashier = await roleCookie(h.app, h.db, 'CASHIER');
  actor = await adminId(h.db);
  ids = await systemAccountIds(h.db, KEYS);
  cashId = ids.CASH;
  for (const m of [1, 2, 3, 5, 6]) await openPeriodRow(h.db, 2026, m);
  const cash = [['CASH', 'CASH', 'USD'], ['CASH_LBP', 'CASH', 'LBP'], ['BANK', 'BANK', 'USD'], ['CASH_PETTY', 'PETTY_CASH', 'USD'], ['CREDIT_CARD_CLEARING', 'BANK', 'USD']] as const;
  await h.db.insert(bankAccounts).values(cash.map(([key, accountType, currency]) => ({ id: newId(), name: key, glAccountId: ids[key], accountType, currency, isActive: true })));

  // the accountant's Q1
  await post('2026-01-01', [usd('CASH', '5000'), usd('BANK', '2000'), lbpIn('CASH_LBP', '8950000', '100'), usd('OPENING_BALANCE_EQUITY', '0', '7100')]);
  await post('2026-01-10', buybackLines({ karat: 'K21', weightGrams: '10', buyPriceUsd: '850' }, ids));
  await post('2026-01-12', [usd('STONE_INVENTORY', '400'), usd('CASH', '0', '400')]);
  await post('2026-02-03', [
    usd('CASH', '1332'), usd('SALES_REVENUE', '0', '1200'), usd('VAT_PAYABLE', '0', '132'),
    k21('METAL_COGS', '600', '0', '6', '0'), k21('METAL_INVENTORY', '0', '600', '0', '6'),
    usd('STONE_COGS', '150'), usd('STONE_INVENTORY', '0', '150'),
  ]);
  await post('2026-02-10', [lbpIn('CASH_LBP', '4475000', '50'), usd('SALES_REVENUE', '0', '50')]);
  await post('2026-03-01', [usd('RENT_EXPENSE', '300'), usd('BANK', '0', '300')]);
  await post('2026-03-15', [usd('BANK', '1000'), usd('CASH', '0', '1000')]);

  // test_account_statement_running_balance, and an account named in Arabic
  await post('2026-05-25', [usd('CASH', '5000'), usd('OPENING_BALANCE_EQUITY', '0', '5000')]);
  await post('2026-06-05', [usd('CASH', '1000'), usd('SALES_REVENUE', '0', '1000')]);
  await post('2026-06-06', [usd('RENT_EXPENSE', '150'), usd('CASH', '0', '150')]);
  arabicId = newId();
  await h.db.insert(glAccounts).values({ id: arabicId, code: '799001', name: 'مبيعات الذهب', type: 'INCOME', denomination: 'MONEY', normalBalance: 'CREDIT', currency: 'USD', isActive: true });
  await post('2026-06-20', [usd('BANK', '25'), { accountId: arabicId, baseCredit: '25', moneyCredit: '25' }]);
}, 60_000);
afterAll(() => h.close());

const ROUTES = [...ALL, ACCOUNT];

describe('access', () => {
  it('no session → 401 on all five routes', async () => {
    for (const r of ROUTES) {
      const res = await get(typeof r === 'function' ? r() : r, null);
      expect(res.statusCode, String(r)).toBe(401);
    }
  });

  it("a cashier → 403 'Accounting access required'; an accountant and an admin → 200, on all five routes", async () => {
    for (const r of ROUTES) {
      const url = typeof r === 'function' ? r() : r;
      const no = await get(url, cashier);
      expect([no.statusCode, no.json()], url).toEqual([403, { detail: 'Accounting access required' }]);
      for (const who of [accountant, admin]) expect((await get(url, who)).statusCode, url).toBe(200);
    }
  });

  it('a trailing slash → 404 on all five routes', async () => {
    for (const r of ROUTES) {
      const url = typeof r === 'function' ? r() : r;
      const [path, q] = url.split('?');
      expect((await get(`${path}/?${q}`, admin)).statusCode, url).toBe(404);
    }
  });
});

describe('validation', () => {
  it("start missing → 422 missing at ['query','start']", async () => {
    const res = await get('/income-statement?end=2026-03-31');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'missing', loc: ['query', 'start'], msg: 'Field required' })]);
  });

  it("as_of '2026-02-30' → Pydantic's date text", async () => {
    const res = await get('/balance-sheet?as_of=2026-02-30');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([
      expect.objectContaining({
        type: 'date_from_datetime_parsing', loc: ['query', 'as_of'], msg: 'Input should be a valid date or datetime, day value is outside expected range',
        ctx: { error: 'day value is outside expected range' },
      }),
    ]);
  });

  it('NUL in account_id → 422', async () => {
    const res = await get(`/account-statement?account_id=a%00b&${Q1}`);
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'value_error', loc: ['query', 'account_id'], msg: 'Value error, text must not contain NUL characters' })]);
  });
});

describe('JSON', () => {
  it('income statement: the Q1 figures, STONE_COGS under cogs', async () => {
    const res = await get(`/income-statement?${Q1}`);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.cogs_lines.map((l: { system_key: string }) => l.system_key)).toEqual(['METAL_COGS', 'STONE_COGS']);
    expect([d.revenue, d.cogs, d.gross_profit, d.operating_expenses, d.net_profit]).toEqual(['1250.00', '750.00', '500.00', '300.00', '200.00']);
  });

  it('balance sheet: balanced, K21 4.000', async () => {
    const d = (await get('/balance-sheet?as_of=2026-03-31')).json();
    expect([d.total_assets, d.balanced, d.metal_position]).toEqual(['7432.00', true, [{ karat: 'K21', net_grams: '4.000' }]]);
  });

  it('cash flow: reconciles, closing 6932.00', async () => {
    const d = (await get(`/cash-flow?${Q1}`)).json();
    expect([d.closing_cash, d.reconciles]).toEqual(['6932.00', true]);
  });

  it('cash flow reads one snapshot', async () => {
    const { result, texts } = await countQueries(() => get(`/cash-flow?${Q1}`));
    expect(result.statusCode).toBe(200);
    // both statements (a select and a with) sit between one repeatable-read begin and its commit
    const begin = texts.findIndex((t) => /^begin/.test(t) && /repeatable read/.test(t) && /read only/.test(t));
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(texts.slice(begin + 1)).toEqual([expect.stringMatching(/^select/), expect.stringMatching(/^with/), 'commit']);
  });

  it('account statement: Q1 cash runs 5000.00, 4150.00, 3750.00, 5082.00, 4082.00', async () => {
    const d = (await get(ACCOUNT())).json();
    expect(d.rows.map((r: { running_balance: string }) => r.running_balance)).toEqual(['5000.00', '4150.00', '3750.00', '5082.00', '4082.00']);
    expect(d.closing_balance).toBe('4082.00');
  });

  it('port of test_account_statement_running_balance: the 5000.00 opening of the port joins the Q1 balance of 4082.00: running [10082.00, 9932.00]', async () => {
    const d = (await get(`/account-statement?account_id=${cashId}&${JUNE}`)).json();
    expect([d.opening_balance, d.rows.map((r: { running_balance: string }) => r.running_balance), d.closing_balance]).toEqual(['9082.00', ['10082.00', '9932.00'], '9932.00']);
    expect(d.code && d.name).toBeTruthy();
  });

  it("an unknown account → 404 'Account not found' (Python 500), also with xlsx", async () => {
    for (const f of ['', '&format=xlsx']) {
      const res = await get(`/account-statement?account_id=nope&${Q1}${f}`);
      expect([res.statusCode, res.json()]).toEqual([404, { detail: 'Account not found' }]);
    }
  });

  it("a 10,000-character account_id → 404 'Account not found'", async () => {
    const res = await get(`/account-statement?account_id=${'a'.repeat(10_000)}&${Q1}`);
    expect([res.statusCode, res.json()]).toEqual([404, { detail: 'Account not found' }]);
  });
});

describe('format', () => {
  it("format=pdf → a PDF download on the three statements; on the account statement → JSON", async () => {
    for (const url of ALL) {
      const res = await get(`${url}&format=pdf&lang=ar`);
      expect([res.statusCode, res.headers['content-type']], url).toEqual([200, 'application/pdf']);
      expect(res.rawPayload.subarray(0, 5).toString(), url).toBe('%PDF-');
    }
    const res = await get(`${ACCOUNT()}&format=pdf`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it('format=XLSX (any other value) → JSON', async () => {
    for (const f of ['XLSX', 'csv', '']) {
      for (const url of [...ALL, ACCOUNT()]) {
        const res = await get(`${url}&format=${f}`);
        expect([res.statusCode, res.headers['content-type']], `${url} ${f}`).toEqual([200, expect.stringMatching(/json/)]);
      }
    }
  });
});

describe('Excel', () => {
  it("income statement: sheet 'P&L', title, section rows then the seven summary rows; STONE_COGS under COGS, cell by cell with the JSON", async () => {
    const res = await get(`/income-statement?${Q1}&format=xlsx`);
    expect(res.headers['content-disposition']).toBe('attachment; filename="income-statement-2026-01-01-2026-03-31.xlsx"');
    const [sheet, ...rest] = (await readXlsx(res.rawPayload)).sheets;
    expect(rest).toEqual([]);
    expect(sheet?.name).toBe('P&L');
    const d = (await get(`/income-statement?${Q1}`)).json();
    const line = (l: { name: string; code: string; amount: string }) => [l.name, l.code, num(l.amount)];
    expect(sheet?.rows).toEqual([
      ['Income Statement 2026-01-01 → 2026-03-31', null, null],
      ['Account', 'Code', 'Amount'],
      ['Revenue', null, null], ...d.revenue_lines.map(line),
      ['COGS', null, null], ...d.cogs_lines.map(line),
      ['Operating expenses', null, null], ...d.opex_lines.map(line),
      ['Other income/(expense)', null, null], ...d.other_lines.map(line),
      ['Revenue', null, num(d.revenue)], ['COGS', null, num(d.cogs)], ['Gross profit', null, num(d.gross_profit)],
      ['Operating expenses', null, num(d.operating_expenses)], ['Operating profit', null, num(d.operating_profit)],
      ['Other income/(expense)', null, num(d.other_income_expense)], ['Net profit', null, num(d.net_profit)],
    ]);
    const cogs = sheet!.rows.findIndex((r) => r[0] === 'COGS');
    expect(sheet!.rows.slice(cogs + 1, cogs + 3).map((r) => r[0])).toEqual(['Metal COGS', 'Stone COGS']);
    expect(sheet?.bold).toEqual([1, 2]);
  });

  it("balance sheet: both sheets, K21 4.000 as a number; 'Metal Position' only when there is metal", async () => {
    const res = await get('/balance-sheet?as_of=2026-03-31&format=xlsx');
    expect(res.headers['content-disposition']).toBe('attachment; filename="balance-sheet-2026-03-31.xlsx"');
    const [bs, metal, ...rest] = (await readXlsx(res.rawPayload)).sheets;
    expect(rest).toEqual([]);
    expect(bs?.name).toBe('Balance Sheet');
    const d = (await get('/balance-sheet?as_of=2026-03-31')).json();
    const line = (l: { name: string; amount: string }) => [l.name, num(l.amount)];
    expect(bs?.rows).toEqual([
      ['Balance Sheet as of 2026-03-31', null], ['Account', 'Amount'],
      ['ASSETS', null], ...d.asset_lines.map(line), ['Total assets', num(d.total_assets)],
      ['LIABILITIES', null], ...d.liability_lines.map(line), ['Total liabilities', num(d.total_liabilities)],
      ['EQUITY', null], ...d.equity_lines.map(line), ['Total equity', num(d.total_equity)],
    ]);
    expect(metal?.name).toBe('Metal Position');
    expect(metal?.rows).toEqual([['Metal position (grams per karat)', null], ['Karat', 'Net grams'], ['K21', 4]]);
    const none = await sheetsOf('/balance-sheet?as_of=2025-12-31&format=xlsx');
    expect(none.map((s) => s.name)).toEqual(['Balance Sheet']);
  });

  it('cash flow: Opening cash, the categories, Net change, Closing cash', async () => {
    const res = await get(`/cash-flow?${Q1}&format=xlsx`);
    expect(res.headers['content-disposition']).toBe('attachment; filename="cash-flow-2026-01-01-2026-03-31.xlsx"');
    const [sheet, ...rest] = (await readXlsx(res.rawPayload)).sheets;
    expect(rest).toEqual([]);
    expect(sheet?.name).toBe('Cash Flow');
    expect(sheet?.rows).toEqual([
      ['Cash Flow 2026-01-01 → 2026-03-31', null], ['Item', 'Amount'],
      ['Opening cash', 0], ['Sales & receipts', 1382], ['Supplier & purchase payments', -1250], ['Operating expenses paid', -300], ['Owner / equity', 7100],
      ['Net change', 6932], ['Closing cash', 6932],
    ]);
  });

  it('account statement: opening in the fourth column, dates as text, file account-530001-2026-01-01-2026-03-31.xlsx', async () => {
    const res = await get(`${ACCOUNT()}&format=xlsx`);
    expect(res.headers['content-disposition']).toBe('attachment; filename="account-530001-2026-01-01-2026-03-31.xlsx"');
    const d = (await get(ACCOUNT())).json();
    const [sheet, ...rest] = (await readXlsx(res.rawPayload)).sheets;
    expect(rest).toEqual([]);
    expect(sheet?.name).toBe('Account');
    expect(sheet?.rows).toEqual([
      [`${d.code} ${d.name} — 2026-01-01 → 2026-03-31`, null, null, null, null, null],
      ['Entry', 'Date', 'Memo', 'Debit/Open', 'Credit', 'Balance'],
      ['Opening balance', null, null, 0, null, null],
      ...d.rows.map((r: { entry_no: string; date: string; memo: string; debit: string; credit: string; running_balance: string }) => [r.entry_no, r.date, r.memo, num(r.debit), num(r.credit), num(r.running_balance)]),
      ['Closing balance', null, null, 4082, null, null],
    ]);
    expect(typeof sheet?.rows[3]?.[1]).toBe('string');
  });

  it('an account named in Arabic keeps its name in the Excel file', async () => {
    const acct = (await sheetsOf(`/account-statement?account_id=${arabicId}&${JUNE}&format=xlsx`))[0];
    expect(acct?.rows[0]?.[0]).toBe('799001 مبيعات الذهب — 2026-06-01 → 2026-06-30');
    const pnl = (await sheetsOf(`/income-statement?${JUNE}&format=xlsx`))[0];
    expect(pnl?.rows).toContainEqual(['مبيعات الذهب', '799001', 25]);
  });

  it('a 20,000-line account statement streams to the end', async () => {
    // 200 entries of 100 cash lines each, all on 2026-05-10: few chained entries, many lines
    for (let e = 0; e < 200; e++) {
      const lines = Array.from({ length: 100 }, () => usd('CASH', '1'));
      await post('2026-05-10', [...lines, usd('OPENING_BALANCE_EQUITY', '0', '100')]);
    }
    const res = await get(`/account-statement?account_id=${cashId}&start=2026-05-10&end=2026-05-10&format=xlsx`);
    expect(res.statusCode).toBe(200);
    const sheet = (await readXlsx(res.rawPayload)).sheets[0];
    expect(sheet?.rows).toHaveLength(20_000 + 4);
    expect(sheet?.rows.at(-1)).toEqual(['Closing balance', null, null, 4082 + 20_000, null, null]);
  }, 120_000);
});

describe('KPIs', () => {
  const KPIS = `/kpis?${Q1}`;

  it('JSON: Python key set, Q1 figures (cogs 750.00, dsi 30.00, current 56.30)', async () => {
    const res = await get(KPIS);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(Object.keys(d)).toEqual(['start', 'end', 'days', 'dsi', 'inventory_turnover', 'dpo', 'gross_margin', 'net_margin', 'metal_turnover', 'dso', 'ccc', 'current_ratio', 'quick_ratio']);
    expect([d.days, d.dsi, d.current_ratio.value, d.ccc]).toEqual([90, { value: '30.00', avg_inventory: '250.00', cogs: '750.00' }, '56.30', { value: null, dso: null, dsi: '30.00', dpo: '0.00' }]);
  });

  it("xlsx: title 'Financial KPIs 2026-06-01 → 2026-06-30 (30 days)', file kpis-2026-06-01-2026-06-30.xlsx, cells equal the JSON", async () => {
    const res = await get(`/kpis?${JUNE}&format=xlsx`);
    expect(res.headers['content-disposition']).toBe('attachment; filename="kpis-2026-06-01-2026-06-30.xlsx"');
    const [sheet, ...rest] = (await readXlsx(res.rawPayload)).sheets;
    expect(rest).toEqual([]);
    expect(sheet?.name).toBe('KPIs');
    expect(sheet?.rows.slice(0, 2)).toEqual([['Financial KPIs 2026-06-01 → 2026-06-30 (30 days)', null, null], ['KPI', 'Value', 'Inputs']]);
    const d = (await get(`/kpis?${JUNE}`)).json();
    const keys = ['dsi', 'inventory_turnover', 'dpo', 'gross_margin', 'net_margin', 'metal_turnover', 'dso', 'ccc', 'current_ratio', 'quick_ratio'];
    expect(sheet?.rows.slice(2).map((r) => r[1])).toEqual(keys.map((k) => (d[k].value === null ? 'n/a' : num(d[k].value))));
    expect(sheet?.rows).toHaveLength(12);
  });

  it('format=pdf → JSON', async () => {
    const res = await get(`${KPIS}&format=pdf`);
    expect([res.statusCode, res.headers['content-type']]).toEqual([200, expect.stringMatching(/json/)]);
  });

  it("start=0001-01-01 → 200 with opening inventory, AR and AP 0.00 (Python 500)", async () => {
    const res = await get('/kpis?start=0001-01-01&end=2026-03-31');
    expect(res.statusCode).toBe(200);
    const [a, b] = [res.json(), (await get(KPIS)).json()];
    expect([a.days, a.dsi.avg_inventory, a.dso.avg_ar, a.dpo.avg_ap]).toEqual([739_706, b.dsi.avg_inventory, b.dso.avg_ar, b.dpo.avg_ap]);
  });

  it('one snapshot: four statements between one repeatable-read begin and its commit', async () => {
    const { texts } = await countQueries(() => get(KPIS));
    const begin = texts.findIndex((t) => /^begin/.test(t) && /repeatable read/.test(t) && /read only/.test(t));
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(texts.slice(begin + 1, -1)).toHaveLength(4);
    expect(texts.at(-1)).toBe('commit');
  });

  it("no session → 401; a cashier → 403 'Accounting access required'; accountant and admin → 200; trailing slash → 404; start missing → 422", async () => {
    expect((await get(KPIS, null)).statusCode).toBe(401);
    const no = await get(KPIS, cashier);
    expect([no.statusCode, no.json()]).toEqual([403, { detail: 'Accounting access required' }]);
    for (const who of [accountant, admin]) expect((await get(KPIS, who)).statusCode).toBe(200);
    expect((await get(`/kpis/?${Q1}`)).statusCode).toBe(404);
    const miss = await get('/kpis?end=2026-03-31');
    expect([miss.statusCode, issues(miss)]).toEqual([422, [expect.objectContaining({ type: 'missing', loc: ['query', 'start'] })]]);
  });
});
