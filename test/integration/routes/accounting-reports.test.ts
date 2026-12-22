import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminCookie, roleCookie, type Harness } from '../../helpers/app.js';
import { readXlsx } from '../../../tools/record/contract-types.js';
import { accountingHarness, adminId, countQueries, issues, openPeriodRow, postManual, snapshotSelects, systemAccountId } from '../../helpers/gl.js';

let h: Harness;
let admin: string;
let accountant: string;
let cashier: string;
let manager: string;
let cash: string;
let rev: string;
let cogs: string;
let inv: string;

const BASE = '/api/accounting';
const TB = '/trial-balance?as_of=2026-11-30';
const GL = (id: string) => `/general-ledger?account_id=${id}&start=2026-11-01&end=2026-11-30`;
const get = (url: string, cookie: string | null = accountant) => h.app.inject({ method: 'GET', url: BASE + url, headers: cookie ? { cookie } : {} });

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  cashier = await roleCookie(h.app, h.db, 'CASHIER');
  manager = await roleCookie(h.app, h.db, 'MANAGER');
  cash = await systemAccountId(h.db, 'CASH');
  rev = await systemAccountId(h.db, 'SALES_REVENUE');
  cogs = await systemAccountId(h.db, 'METAL_COGS');
  inv = await systemAccountId(h.db, 'METAL_INVENTORY');
  await openPeriodRow(h.db, 2026, 10);
  await openPeriodRow(h.db, 2026, 11);
  const actor = await adminId(h.db);
  await postManual(h.db, actor, '2026-10-15', [
    { accountId: cash, baseDebit: '700', moneyDebit: '700' },
    { accountId: rev, baseCredit: '700', moneyCredit: '700' },
  ]);
  await postManual(h.db, actor, '2026-11-14', [
    { accountId: cogs, moneyDebit: '1.11', moneyCredit: '2.22', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21' },
    { accountId: inv, moneyDebit: '8.88', moneyCredit: '9.99', currency: 'LBP', fxRate: '89500', baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21' },
  ]);
  await postManual(h.db, actor, '2026-11-20', [
    { accountId: cash, baseDebit: '50.50', moneyDebit: '50.50', memo: 'line memo' },
    { accountId: rev, baseCredit: '50.50', moneyCredit: '50.50' },
  ]);
}, 30_000);
afterAll(() => h.close());

const ROUTES = [
  ['/trial-balance', '?as_of=2026-11-30'],
  ['/general-ledger', '?account_id=x&start=2026-11-01&end=2026-11-30'],
] as const;

describe('access', () => {
  it('no session → 401 on both routes', async () => {
    for (const [path, q] of ROUTES) {
      const res = await get(path + q, null);
      expect(res.statusCode, path).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
  });

  it("cashier and manager → 403 'Accounting access required' on both, even for a bad query", async () => {
    for (const who of [cashier, manager]) {
      for (const [path, q] of ROUTES) {
        for (const query of [q, '']) {
          const res = await get(path + query, who);
          expect(res.statusCode, path + query).toBe(403);
          expect(res.json()).toEqual({ detail: 'Accounting access required' });
        }
      }
    }
  });

  it('accountant and admin → 200', async () => {
    for (const who of [accountant, admin]) {
      expect((await get(TB, who)).statusCode).toBe(200);
      expect((await get(GL(cash), who)).statusCode).toBe(200);
    }
  });

  it('a trailing slash → 404 on both', async () => {
    for (const [path, q] of ROUTES) expect((await get(`${path}/${q}`, admin)).statusCode, path).toBe(404);
  });
});

describe('trial balance', () => {
  it('answers the contract shape with exact strings; the DUAL line keeps every column apart (R15)', async () => {
    const res = await get(TB);
    expect(res.statusCode).toBe(200);
    const tb = res.json();
    expect(Object.keys(tb)).toEqual(['as_of', 'accounts', 'total_base_debit', 'total_base_credit', 'balanced', 'metal_by_karat', 'metal_balanced']);
    expect(tb).toMatchObject({
      as_of: '2026-11-30', total_base_debit: '760.49', total_base_credit: '760.49', balanced: true, metal_balanced: true,
      metal_by_karat: { K21: { debit_grams: '14.443', credit_grams: '14.443' } },
    });
    expect(tb.accounts.map((a: { code: string }) => a.code)).toEqual(['370011', '530001', '611701', '701000']);
    expect(tb.accounts[0]).toEqual({
      account_id: inv, code: '370011', name: 'Metal Inventory', type: 'ASSET', system_key: 'METAL_INVENTORY',
      base_debit: '5.55', base_credit: '4.44', net_base: '1.11',
      money_by_currency: { LBP: { debit: '8.88', credit: '9.99' } },
      metal_by_karat: { K21: { debit_grams: '7.777', credit_grams: '6.666', net_grams: '1.111' } },
    });
    expect(tb.accounts[2]).toMatchObject({
      system_key: 'METAL_COGS', base_debit: '4.44', base_credit: '5.55', net_base: '-1.11',
      money_by_currency: { USD: { debit: '1.11', credit: '2.22' } },
      metal_by_karat: { K21: { debit_grams: '6.666', credit_grams: '7.777', net_grams: '-1.111' } },
    });
  });

  it('as_of is read as a date: an earlier day leaves later entries out', async () => {
    const tb = (await get('/trial-balance?as_of=2026-10-31')).json();
    expect(tb).toMatchObject({ total_base_debit: '700.00', total_base_credit: '700.00', metal_by_karat: {} });
  });

  it("as_of missing → 422 missing ['query','as_of']", async () => {
    const res = await get('/trial-balance');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'missing', loc: ['query', 'as_of'], msg: 'Field required' })]);
  });

  it("as_of '2026-13-01' → 422 month text", async () => {
    const res = await get('/trial-balance?as_of=2026-13-01');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([
      {
        type: 'date_from_datetime_parsing', loc: ['query', 'as_of'], msg: 'Input should be a valid date or datetime, month value is outside expected range of 1-12',
        input: '2026-13-01', ctx: { error: 'month value is outside expected range of 1-12' },
      },
    ]);
  });

  it("as_of '0000-01-01' → 422 year 0 text, not a 500 (R4)", async () => {
    const res = await get('/trial-balance?as_of=0000-01-01');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([
      { type: 'date_parsing', loc: ['query', 'as_of'], msg: 'Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range', input: '0000-01-01', ctx: { error: 'year 0 is out of range' } },
    ]);
  });

  it('as_of too short → 422', async () => {
    const res = await get('/trial-balance?as_of=abc');
    expect(res.statusCode).toBe(422);
    expect(issues(res)[0]).toMatchObject({ type: 'date_from_datetime_parsing', ctx: { error: 'input is too short' } });
  });

  it('format=xlsx → an Excel file; any other format is plain JSON', async () => {
    const res = await get(`${TB}&format=xlsx`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toBe('attachment; filename="trial-balance-2026-11-30.xlsx"');
    const [sheet, ...rest] = (await readXlsx(res.rawPayload)).sheets;
    expect(rest).toEqual([]);
    expect(sheet?.name).toBe('Trial Balance');
    expect(sheet?.rows[0]?.[0]).toBe('Trial Balance as of 2026-11-30');
    expect(sheet?.rows[1]).toEqual(['Code', 'Account', 'Debit (USD)', 'Credit (USD)', 'Metal (g/karat)']);
    expect(sheet?.bold).toEqual([1, 2]);
    for (const f of ['csv', 'XLSX', '']) expect((await get(`${TB}&format=${f}`)).statusCode, f).toBe(200);
  });

  it("trial balance xlsx: the same figures as the JSON; last row ['', 'Total', total debit, total credit, null]; debit and credit are number cells; the metal column is the TB's karat order", async () => {
    const json = (await get(TB)).json();
    const sheet = (await readXlsx((await get(`${TB}&format=xlsx`)).rawPayload)).sheets[0];
    const rows = sheet?.rows.slice(2) ?? [];
    expect(rows).toHaveLength(json.accounts.length + 1);
    expect(rows.at(-1)).toEqual([null, 'Total', Number(json.total_base_debit), Number(json.total_base_credit), null]);
    json.accounts.forEach((a: { code: string; name: string; base_debit: string; base_credit: string; metal_by_karat: Record<string, { net_grams: string }> }, i: number) => {
      const metal = Object.entries(a.metal_by_karat).map(([k, m]) => `${k}: ${m.net_grams}`).join(', ');
      expect(rows[i], a.code).toEqual([a.code, a.name, Number(a.base_debit), Number(a.base_credit), metal || null]);
    });
    expect(rows.some((r) => r[4] === 'K21: -1.111')).toBe(true);
  });

  it('one select, inside one repeatable-read snapshot', async () => {
    const { result, texts } = await countQueries(() => get(TB));
    expect(result.statusCode).toBe(200);
    expect(snapshotSelects(texts)).toBe(1);
  });
});

describe('general ledger', () => {
  it('opening from before start, rows with the entry memo, running balance and grams', async () => {
    const res = await get(GL(cash));
    expect(res.statusCode).toBe(200);
    const led = res.json();
    expect(Object.keys(led)).toEqual(['account_id', 'code', 'name', 'type', 'system_key', 'start', 'end', 'opening_balance', 'closing_balance', 'opening_grams', 'closing_grams', 'rows']);
    expect(led).toMatchObject({
      account_id: cash, code: '530001', name: 'Cash (USD)', type: 'ASSET', system_key: 'CASH', start: '2026-11-01', end: '2026-11-30',
      opening_balance: '700.00', closing_balance: '750.50', opening_grams: '0.000', closing_grams: '0.000',
    });
    expect(led.rows).toHaveLength(1);
    expect(Object.keys(led.rows[0])).toEqual(['entry_id', 'entry_no', 'date', 'memo', 'debit', 'credit', 'running_balance', 'metal_debit_grams', 'metal_credit_grams', 'running_grams']);
    expect(led.rows[0]).toMatchObject({ entry_no: 'JE-20261120-001', date: '2026-11-20', memo: 'manual', debit: '50.50', credit: '0.00', running_balance: '750.50', running_grams: '0.000' });
  });

  it('the DUAL line keeps debit, credit and grams in their own fields (R15)', async () => {
    const led = (await get(GL(cogs))).json();
    expect(led.rows).toEqual([
      expect.objectContaining({ debit: '4.44', credit: '5.55', running_balance: '-1.11', metal_debit_grams: '6.666', metal_credit_grams: '7.777', running_grams: '-1.111' }),
    ]);
    expect([led.opening_balance, led.closing_balance, led.opening_grams, led.closing_grams]).toEqual(['0.00', '-1.11', '0.000', '-1.111']);
  });

  it('start after end → no rows, closing = opening', async () => {
    const led = (await get(`/general-ledger?account_id=${cash}&start=2026-11-30&end=2026-11-01`)).json();
    expect(led.rows).toEqual([]);
    expect([led.opening_balance, led.closing_balance]).toEqual(['750.50', '750.50']);
  });

  it("general-ledger unknown account → 404 'Account not found'", async () => {
    const res = await get(GL('no-such-account'));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Account not found' });
  });

  it('an empty account_id is an unknown account, not a validation error (Python str)', async () => {
    expect((await get(GL(''))).statusCode).toBe(404);
  });

  it('missing account_id, start and end → three 422 issues in parameter order', async () => {
    const res = await get('/general-ledger');
    expect(res.statusCode).toBe(422);
    expect(issues(res).map((i) => [i.type, i.loc])).toEqual([['missing', ['query', 'account_id']], ['missing', ['query', 'start']], ['missing', ['query', 'end']]]);
  });

  it('a bad start and a bad end are both reported', async () => {
    const res = await get(`/general-ledger?account_id=${cash}&start=2026-13-01&end=2026-02-30`);
    expect(res.statusCode).toBe(422);
    expect(issues(res).map((i) => [i.loc[1], i.ctx?.error])).toEqual([['start', 'month value is outside expected range of 1-12'], ['end', 'day value is outside expected range']]);
  });

  it('NUL in account_id → 422', async () => {
    const res = await get(GL('a%00b'));
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'value_error', loc: ['query', 'account_id'], msg: 'Value error, text must not contain NUL characters' })]);
  });

  it('format=xlsx on the ledger → an Excel file named general-ledger-{code}-{start}-{end}.xlsx; an unknown account with xlsx is still 404', async () => {
    const json = (await get(GL(cash))).json();
    const res = await get(`${GL(cash)}&format=xlsx`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="general-ledger-${json.code}-2026-11-01-2026-11-30.xlsx"`);
    const sheet = (await readXlsx(res.rawPayload)).sheets[0];
    expect(sheet?.name).toBe('Account');
    expect(sheet?.rows).toEqual([
      [`${json.code} ${json.name} — 2026-11-01 → 2026-11-30`, null, null, null, null, null],
      ['Entry', 'Date', 'Memo', 'Debit/Open', 'Credit', 'Balance'],
      ['Opening balance', null, null, Number(json.opening_balance), null, null],
      ...json.rows.map((r: { entry_no: string; date: string; memo: string; debit: string; credit: string; running_balance: string }) => [r.entry_no, r.date, r.memo, Number(r.debit), Number(r.credit), Number(r.running_balance)]),
      ['Closing balance', null, null, Number(json.closing_balance), null, null],
    ]);
    expect(sheet?.bold).toEqual([1, 2]);
    expect((await get(`${GL('no-such-account')}&format=xlsx`)).statusCode).toBe(404);
  });

  it("a 10,000-character account_id → 404 'Account not found'", async () => {
    const res = await get(GL('a'.repeat(10_000)));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Account not found' });
  });

  it('three selects, inside one repeatable-read snapshot', async () => {
    const { result, texts } = await countQueries(() => get(GL(cash)));
    expect(result.statusCode).toBe(200);
    expect(snapshotSelects(texts)).toBe(3);
  });
});
