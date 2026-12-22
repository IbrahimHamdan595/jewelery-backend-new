import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { newId } from '../../../src/core/ids.js';
import { bankAccounts } from '../../../src/db/schema.js';
import { readXlsx } from '../../../tools/record/contract-types.js';
import { adminCookie, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, openPeriodRow, postManual } from '../../helpers/gl.js';
import { fakePdf } from '../../helpers/pdf.js';

const KEYS = ['CASH', 'BANK', 'SALES_REVENUE', 'VAT_PAYABLE', 'STONE_COGS', 'RENT_EXPENSE', 'FX_GAIN', 'OPENING_BALANCE_EQUITY'] as const;
type Key = (typeof KEYS)[number];

const BASE = '/api/accounting/statements';
const JUNE = 'start=2026-06-01&end=2026-06-30';
const fake = fakePdf();
let h: Harness;
let accountant: string;
let cashier: string;

const get = (url: string, cookie = accountant) => h.app.inject({ method: 'GET', url: BASE + url, headers: { cookie } });
const html = () => fake.calls[fake.calls.length - 1]!;
/** The amount printed on the bold row `label` ('' when the row is absent). */
const totalOf = (label: string): string => new RegExp(`<tr class="total"><td>${label}</td><td class="num">([^<]*)</td>`).exec(html())?.[1] ?? '';

beforeAll(async () => {
  h = await accountingHarness({}, { pdf: fake });
  await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  cashier = await roleCookie(h.app, h.db, 'CASHIER');
  const actor = await adminId(h.db);
  const ids = await systemAccountIds(h.db, KEYS);
  const usd = (key: Key, debit = '0', credit = '0'): GlLineIn => ({ accountId: ids[key], baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
  for (const m of [5, 6]) await openPeriodRow(h.db, 2026, m);
  await h.db.insert(bankAccounts).values(
    (['CASH', 'BANK'] as const).map((key) => ({ id: newId(), name: key, glAccountId: ids[key], accountType: key, currency: 'USD', isActive: true })),
  );
  const post = (date: string, lines: GlLineIn[]) => postManual(h.db, actor, date, lines);
  await post('2026-05-25', [usd('CASH', '5000'), usd('OPENING_BALANCE_EQUITY', '0', '5000')]);
  // June: revenue 1700, COGS 400, gross 1300, opex 250, operating 1050, other 70, net 1120; VAT owed 187
  await post('2026-06-05', [usd('CASH', '1887'), usd('SALES_REVENUE', '0', '1700'), usd('VAT_PAYABLE', '0', '187')]);
  await post('2026-06-08', [usd('STONE_COGS', '400'), usd('CASH', '0', '400')]);
  await post('2026-06-10', [usd('RENT_EXPENSE', '250'), usd('BANK', '0', '250')]);
  await post('2026-06-12', [usd('CASH', '70'), usd('FX_GAIN', '0', '70')]);
}, 60_000);
afterAll(() => h.close());

/** The JSON and the PDF of one request, side by side. */
async function both(url: string, lang = 'en') {
  const json = (await get(url)).json();
  const res = await get(`${url}&format=pdf&lang=${lang}`);
  return { json, res };
}
const expectPdf = (res: { statusCode: number; headers: Record<string, unknown>; rawPayload: Buffer }, name: string) => {
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toBe('application/pdf');
  expect(res.headers['content-disposition']).toBe(`attachment; filename="${name}"`);
  expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
};

describe('statement PDFs', () => {
  it('income statement format=pdf&lang=ar → income-statement-2026-06-01-2026-06-30.pdf; dir=rtl, قائمة الدخل and the JSON net profit, not the gross profit, on the net row', async () => {
    const { json, res } = await both(`/income-statement?${JUNE}`, 'ar');
    expectPdf(res, 'income-statement-2026-06-01-2026-06-30.pdf');
    expect([json.net_profit, json.gross_profit, json.operating_profit]).toEqual(['1120.00', '1300.00', '1050.00']);
    expect(html()).toContain('dir="rtl"');
    expect(html()).toContain('قائمة الدخل');
    expect(totalOf('صافي الربح')).toBe(json.net_profit);
    expect(totalOf('الربح الإجمالي')).toBe(json.gross_profit);
    expect(totalOf('صافي الربح')).not.toBe(json.gross_profit);
  });

  it('income statement in English prints revenue, gross, operating and net each on its own row', async () => {
    const { json } = await both(`/income-statement?${JUNE}`);
    expect([totalOf('Revenue'), totalOf('Gross profit'), totalOf('Operating profit'), totalOf('Net profit')]).toEqual([
      json.revenue, json.gross_profit, json.operating_profit, json.net_profit,
    ]);
    expect(html()).toContain('Other income/(expense)');
  });

  it('balance sheet format=pdf → balance-sheet-2026-06-30.pdf with the JSON totals on their own rows', async () => {
    const { json, res } = await both('/balance-sheet?as_of=2026-06-30');
    expectPdf(res, 'balance-sheet-2026-06-30.pdf');
    expect(new Set([json.total_assets, json.total_liabilities, json.total_equity]).size).toBe(3);
    expect([totalOf('Total assets'), totalOf('Total liabilities'), totalOf('Total equity')]).toEqual([json.total_assets, json.total_liabilities, json.total_equity]);
    expect(totalOf('Total assets')).not.toBe(json.total_equity);
  });

  it('cash flow format=pdf → cash-flow-2026-06-01-2026-06-30.pdf with the JSON closing cash, not the opening cash, on the closing row', async () => {
    const { json, res } = await both(`/cash-flow?${JUNE}`);
    expectPdf(res, 'cash-flow-2026-06-01-2026-06-30.pdf');
    expect(json.opening_cash).not.toBe(json.closing_cash);
    expect(totalOf('Closing cash')).toBe(json.closing_cash);
    expect(totalOf('Net change')).toBe(json.net_change);
    expect(totalOf('Closing cash')).not.toBe(json.opening_cash);
    expect(html()).toContain(`<td>Opening cash</td><td class="num">${json.opening_cash}</td>`);
  });

  it('format=xlsx still answers the workbook; format= answers JSON', async () => {
    const before = fake.calls.length;
    const x = await get(`/income-statement?${JUNE}&format=xlsx`);
    expect(x.headers['content-disposition']).toBe('attachment; filename="income-statement-2026-06-01-2026-06-30.xlsx"');
    expect((await readXlsx(x.rawPayload)).sheets.length).toBeGreaterThan(0);
    const j = await get(`/income-statement?${JUNE}&format=`);
    expect(j.headers['content-type']).toMatch(/json/);
    expect(fake.calls.length).toBe(before);
  });

  it("a missing start → Phase 13's 422 and nothing is rendered", async () => {
    const before = fake.calls.length;
    const res = await get('/income-statement?end=2026-06-30&format=pdf');
    expect(res.statusCode).toBe(422);
    expect(fake.calls.length).toBe(before);
  });

  it('a cashier → 403 and nothing is rendered', async () => {
    const before = fake.calls.length;
    for (const url of [`/income-statement?${JUNE}`, '/balance-sheet?as_of=2026-06-30', `/cash-flow?${JUNE}`]) {
      const res = await get(`${url}&format=pdf`, cashier);
      expect([res.statusCode, res.json()]).toEqual([403, { detail: 'Accounting access required' }]);
    }
    expect(fake.calls.length).toBe(before);
  });
});
