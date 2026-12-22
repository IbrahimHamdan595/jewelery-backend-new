import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readXlsx } from '../../../tools/record/contract-types.js';
import { adminCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, openPeriodRow, postManual, systemAccountId } from '../../helpers/gl.js';

let h: Harness;
let admin: string;

const get = (q: string) => h.app.inject({ method: 'GET', url: `/api/accounting/tax/vat-return?${q}&format=xlsx`, headers: { cookie: admin } });

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  const actor = await adminId(h.db);
  await openPeriodRow(h.db, 2026, 2);
  const [cash, sales, vat] = await Promise.all(['CASH', 'SALES_REVENUE', 'VAT_PAYABLE'].map((k) => systemAccountId(h.db, k)));
  const line = (accountId: string, dr: string, cr: string) => ({ accountId, baseDebit: dr, moneyDebit: dr, baseCredit: cr, moneyCredit: cr });
  await postManual(h.db, actor, '2026-02-10', [line(cash!, '1332.00', '0'), line(sales!, '0', '1200.00'), line(vat!, '0', '132.00')]);
}, 30_000);
afterAll(() => h.close());

describe('VAT return in Excel', () => {
  it('Q1: both sheets cell by cell, numbers as numbers, the date as text, bold title and headers, the file name', async () => {
    const res = await get('year=2026&quarter=1');
    expect(res.headers['content-disposition']).toBe('attachment; filename="vat-return-2026-Q1.xlsx"');
    const [summary, txns, ...rest] = (await readXlsx(res.rawPayload)).sheets;
    expect(rest).toEqual([]);
    expect(summary).toEqual({
      name: 'VAT Return',
      rows: [['VAT Return 2026 Q1 (2026-01-01 → 2026-03-31)', null], ['Item', 'Amount'], ['Output VAT', 132], ['Input VAT', 0], ['Net payable', 132], ['Direction', 'PAYABLE']],
      bold: [1, 2],
    });
    expect(txns).toEqual({
      name: 'Transactions',
      rows: [['VAT transactions', null, null, null, null], ['Entry', 'Date', 'Source', 'Kind', 'VAT'], ['JE-20260210-001', '2026-02-10', 'MANUAL', 'output', 132]],
      bold: [1, 2],
    });
  });

  it('a quarter with no VAT: NIL and an empty Transactions sheet with its title and headers', async () => {
    const [summary, txns] = (await readXlsx((await get('year=2026&quarter=2')).rawPayload)).sheets;
    expect(summary?.rows.slice(2)).toEqual([['Output VAT', 0], ['Input VAT', 0], ['Net payable', 0], ['Direction', 'NIL']]);
    expect(txns?.rows).toEqual([['VAT transactions', null, null, null, null], ['Entry', 'Date', 'Source', 'Kind', 'VAT']]);
  });
});
