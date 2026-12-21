import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { closeYear } from '../../../src/core/period-close.js';
import { glAccounts, glPeriods, settings, vendorBills } from '../../../src/db/schema.js';
import { adminCookie, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, issues, openPeriodRow, postManual, snapshotSelects, systemAccountId } from '../../helpers/gl.js';

const BASE = '/api/accounting/expenses';
let h: Harness;
let admin: string;
let actor: string;

const get = (url: string, cookie: string | null = admin) => h.app.inject({ method: 'GET', url: BASE + url, headers: cookie ? { cookie } : {} });
const bill = async (over: Record<string, unknown>) => {
  const res = await h.app.inject({
    method: 'POST', url: `${BASE}/bills`, headers: { cookie: admin },
    payload: { vendor_name: 'Landlord', bill_date: '2026-06-03', lines: [{ description: '', expense_system_key: 'RENT_EXPENSE', amount: '100' }], ...over },
  });
  expect(res.statusCode, res.body).toBe(200);
};
const line = (key: string, amount: string) => ({ description: '', expense_system_key: key, amount });
const range = (from: string, until: string) => `?from=${from}&until=${until}`;
const cat = async (from: string, until: string) => (await get(`/reports/by-category${range(from, until)}`)).json();
const spend = async (from: string, until: string) => (await get(`/reports/vendor-spend${range(from, until)}`)).json();

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  actor = await adminId(h.db);
  await h.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
  for (const m of [6, 7, 8, 9]) await openPeriodRow(h.db, 2026, m);
}, 30_000);
afterAll(() => h.close());

describe('the port of test_expense_by_category_and_vendor_spend (June 2026)', () => {
  beforeAll(async () => {
    await bill({ vendor_name: 'Landlord', bill_date: '2026-06-03', lines: [line('RENT_EXPENSE', '1500')] });
    await bill({ vendor_name: 'Electric Co', bill_date: '2026-06-04', payment_system_key: 'CASH', lines: [line('UTILITIES_EXPENSE', '300')] });
  });

  it('by category port: RENT 1500.00 and UTILITIES 300.00 → accounts by code, total \'1800.00\'', async () => {
    const res = await get(`/reports/by-category${range('2026-06-01', '2026-06-30')}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['from', 'until', 'accounts', 'total']);
    expect(body.accounts.map((a: { code: string }) => a.code)).toEqual([...body.accounts.map((a: { code: string }) => a.code)].sort());
    expect(body.accounts.map((a: Record<string, unknown>) => [a.system_key, a.amount])).toEqual([['RENT_EXPENSE', '1500.00'], ['UTILITIES_EXPENSE', '300.00']].sort());
    expect(Object.keys(body.accounts[0])).toEqual(['code', 'name', 'system_key', 'amount']);
    expect([body.from, body.until, body.total]).toEqual(['2026-06-01', '2026-06-30', '1800.00']);
  });

  it("vendor spend port: Landlord '1500.00', Electric Co '300.00', sorted 'Electric Co' then 'Landlord'", async () => {
    const res = await get(`/reports/vendor-spend${range('2026-06-01', '2026-06-30')}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      from: '2026-06-01', until: '2026-06-30', vendors: [{ vendor_name: 'Electric Co', total: '300.00' }, { vendor_name: 'Landlord', total: '1500.00' }], total: '1800.00',
    });
  });
});

describe('C3: vendor spend in dollars', () => {
  it("an 89,500,000 LBP bill at 89500 counts as '1000.00'", async () => {
    await bill({ vendor_name: 'Lira Ltd', bill_date: '2026-07-02', currency: 'LBP', fx_rate: '89500', lines: [line('RENT_EXPENSE', '89500000')] });
    await bill({ vendor_name: 'Lira Ltd', bill_date: '2026-07-03', lines: [line('RENT_EXPENSE', '5.50')] });
    expect(await spend('2026-07-01', '2026-07-31')).toEqual({
      from: '2026-07-01', until: '2026-07-31', vendors: [{ vendor_name: 'Lira Ltd', total: '1005.50' }], total: '1005.50',
    });
  });

  it("a USD bill counts as it is, whatever its stored rate (a Python-era USD bill at 2.000000 → '40.00', not '20.00')", async () => {
    await h.db.insert(vendorBills).values({
      id: newId(), billNo: 'BILL-PY-1', vendorName: 'Old Dollar', billDate: '2026-08-10', currency: 'USD', fxRate: '2', subtotal: '40.00', total: '40.00', amountPaid: '0.00', status: 'OPEN',
    });
    expect(await spend('2026-08-10', '2026-08-10')).toEqual({
      from: '2026-08-10', until: '2026-08-10', vendors: [{ vendor_name: 'Old Dollar', total: '40.00' }], total: '40.00',
    });
  });
});

describe('by category rules', () => {
  it('an expense netted to 0 is hidden', async () => {
    const rent = await systemAccountId(h.db, 'RENT_EXPENSE');
    const cash = await systemAccountId(h.db, 'CASH');
    await postManual(h.db, actor, '2026-09-05', [{ accountId: rent, baseDebit: '50', moneyDebit: '50' }, { accountId: cash, baseCredit: '50', moneyCredit: '50' }]);
    await postManual(h.db, actor, '2026-09-06', [{ accountId: cash, baseDebit: '50', moneyDebit: '50' }, { accountId: rent, baseCredit: '50', moneyCredit: '50' }]);
    expect(await cat('2026-09-01', '2026-09-30')).toEqual({ from: '2026-09-01', until: '2026-09-30', accounts: [], total: '0.00' });
  });

  it('inactive expense accounts still report', async () => {
    const id = newId();
    await h.db.insert(glAccounts).values({ id, code: '900002', name: 'Old expense', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', isActive: true });
    await bill({ vendor_name: 'Old', bill_date: '2026-08-05', lines: [{ description: '', expense_account_id: id, amount: '70' }] });
    await h.db.update(glAccounts).set({ isActive: false }).where(eq(glAccounts.id, id));
    expect((await cat('2026-08-01', '2026-08-31')).accounts).toEqual([{ code: '900002', name: 'Old expense', system_key: null, amount: '70.00' }]);
  });

  it('after a year close dated 2025-12-31, a range holding that day still shows RENT', async () => {
    const june = await openPeriodRow(h.db, 2025, 6);
    await bill({ vendor_name: 'Landlord', bill_date: '2025-06-05', lines: [line('RENT_EXPENSE', '100')] });
    await h.db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.id, june));
    await openPeriodRow(h.db, 2025, 12, 'CLOSED');
    await h.db.transaction((tx) => closeYear(tx, 2025, actor));
    const res = await cat('2025-01-01', '2025-12-31');
    expect(res.accounts.map((a: { system_key: string; amount: string }) => [a.system_key, a.amount])).toEqual([['RENT_EXPENSE', '100.00']]);
    expect(res.total).toBe('100.00');
  });
});

describe('queries and input', () => {
  it('each report is one query', async () => {
    for (const r of ['by-category', 'vendor-spend']) {
      const { result, texts } = await countQueries(() => get(`/reports/${r}${range('2026-06-01', '2026-06-30')}`));
      expect(result.statusCode).toBe(200);
      expect(snapshotSelects(texts), r).toBe(1);
    }
  });

  it("from missing → 422 missing at ['query','from']; until '2026-02-30' → Pydantic's date text", async () => {
    for (const r of ['by-category', 'vendor-spend']) {
      const missing = await get(`/reports/${r}?until=2026-06-30`);
      expect(missing.statusCode).toBe(422);
      expect(issues(missing)).toEqual([expect.objectContaining({ type: 'missing', loc: ['query', 'from'], msg: 'Field required' })]);
      const bad = await get(`/reports/${r}?from=2026-06-01&until=2026-02-30`);
      expect(bad.statusCode).toBe(422);
      expect(issues(bad).map((i) => [i.loc, i.ctx?.error])).toEqual([[['query', 'until'], 'day value is outside expected range']]);
    }
  });

  it('401 without a session, 403 for a cashier, 200 for an accountant', async () => {
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    const accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
    for (const r of ['by-category', 'vendor-spend']) {
      const url = `/reports/${r}${range('2026-06-01', '2026-06-30')}`;
      expect((await get(url, null)).json()).toEqual({ detail: 'Not authenticated' });
      expect((await get(url, null)).statusCode).toBe(401);
      const denied = await get(url, cashier);
      expect([denied.statusCode, denied.json()]).toEqual([403, { detail: 'Accounting access required' }]);
      expect((await get(url, accountant)).statusCode).toBe(200);
    }
  });
});
