import { describe, expect, it } from 'vitest';

import type { AccountLedger, TrialBalance, TrialBalanceAccount } from '../../../src/core/gl-reports.js';
import type { KpiReport } from '../../../src/core/kpis.js';
import { accountSheets, balanceSheets, cashFlowSheets, incomeSheets, kpiSheets, trialBalanceSheets, vatReturnSheets } from '../../../src/core/report-sheets.js';
import type { BalanceSheet, CashFlow, IncomeStatement } from '../../../src/core/statements.js';
import type { VatReturnOut } from '../../../src/core/vat.js';

const acct = (code: string, name: string, d: string, c: string, metal: Record<string, string> = {}): TrialBalanceAccount => ({
  account_id: code,
  code,
  name,
  type: 'ASSET',
  system_key: null,
  base_debit: d,
  base_credit: c,
  money_by_currency: {},
  metal_by_karat: Object.fromEntries(Object.entries(metal).map(([k, g]) => [k, { debit_grams: g, credit_grams: '0.000', net_grams: g }])),
  net_base: d,
});

const tb: TrialBalance = {
  as_of: '2026-06-30',
  accounts: [acct('1000', 'Cash', '1000.00', '0.00', { K18: '1.000', K21: '4.000' }), acct('4000', 'Sales', '0.00', '1000.00')],
  total_base_debit: '1000.00',
  total_base_credit: '1000.00',
  balanced: true,
  metal_by_karat: {},
  metal_balanced: true,
};

describe('trialBalanceSheets', () => {
  it("title 'Trial Balance as of 2026-06-30', headers, last row ['', 'Total', 1000, 1000, null]", () => {
    const [s, ...rest] = trialBalanceSheets(tb);
    expect(rest).toEqual([]);
    expect(s?.name).toBe('Trial Balance');
    expect(s?.title).toBe('Trial Balance as of 2026-06-30');
    expect(s?.headers).toEqual(['Code', 'Account', 'Debit (USD)', 'Credit (USD)', 'Metal (g/karat)']);
    expect(s?.rows.at(-1)).toEqual(['', 'Total', 1000, 1000, '']);
  });

  it('debit and credit cells are number cells', () => {
    expect(trialBalanceSheets(tb)[0]?.rows[0]?.slice(2, 4)).toEqual([1000, 0]);
  });

  it("the metal column reads 'K18: 1.000, K21: 4.000' (the TB's karat order); no metal is empty", () => {
    const rows = trialBalanceSheets(tb)[0]?.rows;
    expect(rows?.[0]?.[4]).toBe('K18: 1.000, K21: 4.000');
    expect(rows?.[1]?.[4]).toBe('');
  });
});

const ledger: AccountLedger = {
  account_id: 'a',
  code: '1000',
  name: 'Cash',
  type: 'ASSET',
  system_key: 'CASH',
  start: '2026-11-01',
  end: '2026-11-30',
  opening_balance: '700.00',
  closing_balance: '750.50',
  opening_grams: '0.000',
  closing_grams: '0.000',
  rows: [{ entry_id: 'e', entry_no: 'JE-1', date: '2026-11-20', memo: 'line memo', debit: '50.50', credit: '0.00', running_balance: '750.50', metal_debit_grams: '0.000', metal_credit_grams: '0.000', running_grams: '0.000' }],
};

describe('accountSheets', () => {
  it('one Account sheet: title, headers, opening in the fourth column, lines, closing', () => {
    const [s, ...rest] = accountSheets(ledger);
    expect(rest).toEqual([]);
    expect(s?.name).toBe('Account');
    expect(s?.title).toBe('1000 Cash — 2026-11-01 → 2026-11-30');
    expect(s?.headers).toEqual(['Entry', 'Date', 'Memo', 'Debit/Open', 'Credit', 'Balance']);
    expect(s?.rows).toEqual([
      ['Opening balance', '', '', 700],
      ['JE-1', '2026-11-20', 'line memo', 50.5, 0, 750.5],
      ['Closing balance', '', '', 750.5],
    ]);
  });
});

const line = (code: string, name: string, amount: string) => ({ code, name, system_key: null, amount });

describe('port of test_sheet_builders_shape', () => {
  const pnl: IncomeStatement = {
    start: '2026-06-01', end: '2026-06-30', revenue_lines: [line('4000', 'Sales', '1000.00')], cogs_lines: [], opex_lines: [], other_lines: [],
    revenue: '1000.00', cogs: '0.00', gross_profit: '1000.00', operating_expenses: '0.00', operating_profit: '1000.00', other_income_expense: '0.00', net_profit: '1000.00',
  };
  const bs: BalanceSheet = {
    as_of: '2026-06-30', all_current: true, asset_lines: [line('1', 'Cash', '5.50')], liability_lines: [], equity_lines: [], total_assets: '5.50',
    total_liabilities: '0.00', total_equity: '5.50', balanced: true, metal_position: [{ karat: 'K21', net_grams: '100.000' }],
  };
  const cf: CashFlow = { start: '2026-06-01', end: '2026-06-30', opening_cash: '0.00', closing_cash: '0.00', categories: [], net_change: '0.00', reconciles: true };

  it('income: headers, title, Net profit last, amounts as numbers', () => {
    const [s, ...rest] = incomeSheets(pnl);
    expect(rest).toEqual([]);
    expect([s?.name, s?.title, s?.headers]).toEqual(['P&L', 'Income Statement 2026-06-01 → 2026-06-30', ['Account', 'Code', 'Amount']]);
    expect(s?.rows.slice(0, 3)).toEqual([['Revenue', '', ''], ['Sales', '4000', 1000], ['COGS', '', '']]);
    expect(s?.rows.at(-1)).toEqual(['Net profit', '', 1000]);
    expect(s?.rows).toHaveLength(4 + 1 + 7);
  });

  it("balance: one sheet without metal, two with; the metal grams are numbers", () => {
    expect(balanceSheets({ ...bs, metal_position: [] })).toHaveLength(1);
    const [main, metal] = balanceSheets(bs);
    expect(main?.rows.slice(0, 3)).toEqual([['ASSETS', ''], ['Cash', 5.5], ['Total assets', 5.5]]);
    expect([metal?.name, metal?.title, metal?.headers, metal?.rows]).toEqual(['Metal Position', 'Metal position (grams per karat)', ['Karat', 'Net grams'], [['K21', 100]]]);
  });

  it('cash flow: opening, categories, net change, closing', () => {
    const withCat = { ...cf, categories: [{ key: 'sales' as const, label: 'Sales & receipts', amount: '12.00' }] };
    expect(cashFlowSheets(withCat)[0]?.rows).toEqual([['Opening cash', 0], ['Sales & receipts', 12], ['Net change', 0], ['Closing cash', 0]]);
    expect(cashFlowSheets(cf)[0]?.title).toBe('Cash Flow 2026-06-01 → 2026-06-30');
  });
});

describe('kpiSheets', () => {
  // Python's test_kpis_sheet_builder_shape data
  const kpis: KpiReport = {
    start: '2026-06-01', end: '2026-06-30', days: 30,
    dsi: { value: '70.71', avg_inventory: '1650.00', cogs: '700.00' },
    inventory_turnover: { value: '0.42', avg_inventory: '1650.00', cogs: '700.00' },
    dpo: { value: '12.86', avg_ap: '300.00', cogs: '700.00' },
    gross_margin: { value: '56.25', gross_profit: '900.00', revenue: '1600.00' },
    net_margin: { value: '50.00', net_profit: '800.00', revenue: '1600.00' },
    metal_turnover: { value: null, avg_metal_grams: '0.000', metal_cogs_grams: '0.000' },
    dso: { value: '52.50', avg_ar: '700.00', credit_sales: '400.00' },
    ccc: { value: '110.36', dso: '52.50', dsi: '70.71', dpo: '12.86' },
    current_ratio: { value: '11.00', current_assets: '3300.00', current_liabilities: '300.00' },
    quick_ratio: { value: '6.67', current_assets: '3300.00', inventory: '1300.00', current_liabilities: '300.00' },
  };

  it("ten rows, 'n/a' for a null value, Python's labels and inputs texts", () => {
    const [s, ...rest] = kpiSheets(kpis);
    expect(rest).toEqual([]);
    expect([s?.name, s?.title, s?.headers]).toEqual(['KPIs', 'Financial KPIs 2026-06-01 → 2026-06-30 (30 days)', ['KPI', 'Value', 'Inputs']]);
    expect(s?.rows).toEqual([
      ['DSI (days)', 70.71, 'avg inv 1650.00 / COGS 700.00'],
      ['Inventory turnover', 0.42, 'COGS 700.00 / avg inv 1650.00'],
      ['DPO (days)', 12.86, 'avg AP 300.00 / COGS 700.00'],
      ['Gross margin (%)', 56.25, 'gross 900.00 / rev 1600.00'],
      ['Net margin (%)', 50, 'net 800.00 / rev 1600.00'],
      ['Metal turnover (grams)', 'n/a', 'metal COGS 0.000g / avg 0.000g'],
      ['DSO (days)', 52.5, 'avg AR 700.00 / credit sales 400.00'],
      ['Cash Conversion Cycle (days)', 110.36, 'DSO 52.50 + DSI 70.71 − DPO 12.86'],
      ['Current ratio', 11, 'assets 3300.00 / liab 300.00'],
      ['Quick ratio', 6.67, '(assets 3300.00 − inv 1300.00) / liab 300.00'],
    ]);
  });

  it("ccc inputs print 'DSO None + DSI 70.71 − DPO 12.86' when DSO is missing", () => {
    const row = kpiSheets({ ...kpis, ccc: { value: null, dso: null, dsi: '70.71', dpo: '12.86' } })[0]?.rows[7];
    expect(row).toEqual(['Cash Conversion Cycle (days)', 'n/a', 'DSO None + DSI 70.71 − DPO 12.86']);
  });
});

describe('vatReturnSheets', () => {
  const vat: VatReturnOut = {
    year: 2026, quarter: 1, from: '2026-01-01', until: '2026-03-31', output_vat: '132.00', input_vat: '0.00', net_payable: '132.00', direction: 'PAYABLE',
    transactions: [{ entry_no: 'JE-20260210-001', date: '2026-02-10', source_type: 'MANUAL', kind: 'output', vat: '132.00' }],
    cash_split: null,
  };

  it("VAT return sheets ['VAT Return', 'Transactions']", () => {
    expect(vatReturnSheets(vat).map((s) => s.name)).toEqual(['VAT Return', 'Transactions']);
  });

  it("summary rows Output VAT 132, Input VAT 0, Net payable 132, Direction 'PAYABLE'; title 'VAT Return 2026 Q1 (2026-01-01 → 2026-03-31)'; file vat-return-2026-Q1.xlsx", () => {
    const [summary, txns] = vatReturnSheets(vat);
    expect(summary).toEqual({
      name: 'VAT Return', title: 'VAT Return 2026 Q1 (2026-01-01 → 2026-03-31)', headers: ['Item', 'Amount'],
      rows: [['Output VAT', 132], ['Input VAT', 0], ['Net payable', 132], ['Direction', 'PAYABLE']],
    });
    expect(txns).toEqual({
      name: 'Transactions', title: 'VAT transactions', headers: ['Entry', 'Date', 'Source', 'Kind', 'VAT'],
      rows: [['JE-20260210-001', '2026-02-10', 'MANUAL', 'output', 132]],
    });
  });

  it('a quarter with no VAT: NIL, an empty Transactions sheet with its title and headers', () => {
    const nil: VatReturnOut = { ...vat, output_vat: '0.00', net_payable: '0.00', direction: 'NIL', transactions: [] };
    const [summary, txns] = vatReturnSheets(nil);
    expect(summary?.rows).toEqual([['Output VAT', 0], ['Input VAT', 0], ['Net payable', 0], ['Direction', 'NIL']]);
    expect([txns?.title, txns?.headers, txns?.rows]).toEqual(['VAT transactions', ['Entry', 'Date', 'Source', 'Kind', 'VAT'], []]);
  });
});
