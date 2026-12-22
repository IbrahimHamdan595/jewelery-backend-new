import type { AccountLedger, TrialBalance } from './gl-reports.js';
import type { KpiReport } from './kpis.js';
import type { BalanceSheet, CashFlow, IncomeStatement } from './statements.js';
import type { VatReturnOut } from './vat.js';
import { decimalCell, type Cell, type Sheet } from './xlsx.js';

/** Python's _tb_sheets: the metal column lists the TB's own karat order (code points), net grams. */
export function trialBalanceSheets(tb: TrialBalance): Sheet[] {
  const rows = tb.accounts.map((a) => [
    a.code,
    a.name,
    decimalCell(a.base_debit),
    decimalCell(a.base_credit),
    Object.entries(a.metal_by_karat)
      .map(([karat, m]) => `${karat}: ${m.net_grams}`)
      .join(', '),
  ]);
  rows.push(['', 'Total', decimalCell(tb.total_base_debit), decimalCell(tb.total_base_credit), '']);
  return [{ name: 'Trial Balance', title: `Trial Balance as of ${tb.as_of}`, headers: ['Code', 'Account', 'Debit (USD)', 'Credit (USD)', 'Metal (g/karat)'], rows }];
}

/** Python's _acct_sheets (general ledger and account statement): opening and closing sit in the fourth column. */
export function accountSheets(l: AccountLedger): Sheet[] {
  const rows = [
    ['Opening balance', '', '', decimalCell(l.opening_balance)],
    ...l.rows.map((r) => [r.entry_no, r.date, r.memo, decimalCell(r.debit), decimalCell(r.credit), decimalCell(r.running_balance)]),
    ['Closing balance', '', '', decimalCell(l.closing_balance)],
  ];
  return [{ name: 'Account', title: `${l.code} ${l.name} — ${l.start} → ${l.end}`, headers: ['Entry', 'Date', 'Memo', 'Debit/Open', 'Credit', 'Balance'], rows }];
}

/** Python's _pnl_sheets: four sections of lines, then the seven summary rows. */
export function incomeSheets(d: IncomeStatement): Sheet[] {
  const sections: [string, IncomeStatement['revenue_lines']][] = [
    ['Revenue', d.revenue_lines],
    ['COGS', d.cogs_lines],
    ['Operating expenses', d.opex_lines],
    ['Other income/(expense)', d.other_lines],
  ];
  const rows: Cell[][] = sections.flatMap(([label, lines]) => [[label, '', ''], ...lines.map((l) => [l.name, l.code, decimalCell(l.amount)])]);
  const summary: [string, string][] = [
    ['Revenue', d.revenue], ['COGS', d.cogs], ['Gross profit', d.gross_profit], ['Operating expenses', d.operating_expenses],
    ['Operating profit', d.operating_profit], ['Other income/(expense)', d.other_income_expense], ['Net profit', d.net_profit],
  ];
  rows.push(...summary.map(([label, v]) => [label, '', decimalCell(v)]));
  return [{ name: 'P&L', title: `Income Statement ${d.start} → ${d.end}`, headers: ['Account', 'Code', 'Amount'], rows }];
}

/** Python's _bs_sheets; the Metal Position sheet only when there is metal. */
export function balanceSheets(d: BalanceSheet): Sheet[] {
  const lines = (ls: BalanceSheet['asset_lines']): Cell[][] => ls.map((l) => [l.name, decimalCell(l.amount)]);
  const rows: Cell[][] = [
    ['ASSETS', ''], ...lines(d.asset_lines), ['Total assets', decimalCell(d.total_assets)],
    ['LIABILITIES', ''], ...lines(d.liability_lines), ['Total liabilities', decimalCell(d.total_liabilities)],
    ['EQUITY', ''], ...lines(d.equity_lines), ['Total equity', decimalCell(d.total_equity)],
  ];
  const sheets: Sheet[] = [{ name: 'Balance Sheet', title: `Balance Sheet as of ${d.as_of}`, headers: ['Account', 'Amount'], rows }];
  if (d.metal_position.length > 0) {
    sheets.push({
      name: 'Metal Position', title: 'Metal position (grams per karat)', headers: ['Karat', 'Net grams'],
      rows: d.metal_position.map((m) => [m.karat, decimalCell(m.net_grams)]),
    });
  }
  return sheets;
}

/** Python's _cf_sheets. */
export function cashFlowSheets(d: CashFlow): Sheet[] {
  const rows: Cell[][] = [
    ['Opening cash', decimalCell(d.opening_cash)],
    ...d.categories.map((c) => [c.label, decimalCell(c.amount)]),
    ['Net change', decimalCell(d.net_change)],
    ['Closing cash', decimalCell(d.closing_cash)],
  ];
  return [{ name: 'Cash Flow', title: `Cash Flow ${d.start} → ${d.end}`, headers: ['Item', 'Amount'], rows }];
}

const none = (x: string | null): string => x ?? 'None'; // Python's f-string prints a missing figure as None

/** Python's _KPI_ROWS: label and inputs text, in order. */
const kpiRow =
  <K extends 'dsi' | 'inventory_turnover' | 'dpo' | 'gross_margin' | 'net_margin' | 'metal_turnover' | 'dso' | 'ccc' | 'current_ratio' | 'quick_ratio'>(key: K, label: string, inputs: (d: KpiReport[K]) => string) =>
  (r: KpiReport): Cell[] => [label, r[key].value === null ? 'n/a' : decimalCell(r[key].value), inputs(r[key])];

const KPI_ROWS = [
  kpiRow('dsi', 'DSI (days)', (d) => `avg inv ${d.avg_inventory} / COGS ${d.cogs}`),
  kpiRow('inventory_turnover', 'Inventory turnover', (d) => `COGS ${d.cogs} / avg inv ${d.avg_inventory}`),
  kpiRow('dpo', 'DPO (days)', (d) => `avg AP ${d.avg_ap} / COGS ${d.cogs}`),
  kpiRow('gross_margin', 'Gross margin (%)', (d) => `gross ${d.gross_profit} / rev ${d.revenue}`),
  kpiRow('net_margin', 'Net margin (%)', (d) => `net ${d.net_profit} / rev ${d.revenue}`),
  kpiRow('metal_turnover', 'Metal turnover (grams)', (d) => `metal COGS ${d.metal_cogs_grams}g / avg ${d.avg_metal_grams}g`),
  kpiRow('dso', 'DSO (days)', (d) => `avg AR ${d.avg_ar} / credit sales ${d.credit_sales}`),
  kpiRow('ccc', 'Cash Conversion Cycle (days)', (d) => `DSO ${none(d.dso)} + DSI ${none(d.dsi)} − DPO ${none(d.dpo)}`),
  kpiRow('current_ratio', 'Current ratio', (d) => `assets ${d.current_assets} / liab ${d.current_liabilities}`),
  kpiRow('quick_ratio', 'Quick ratio', (d) => `(assets ${d.current_assets} − inv ${d.inventory}) / liab ${d.current_liabilities}`),
];

/** Python's _kpis_sheets: a missing value prints "n/a". */
export function kpiSheets(d: KpiReport): Sheet[] {
  return [{ name: 'KPIs', title: `Financial KPIs ${d.start} → ${d.end} (${d.days} days)`, headers: ['KPI', 'Value', 'Inputs'], rows: KPI_ROWS.map((row) => row(d)) }];
}

/** Python's _vat_sheets: the summary, then every transaction (the date is text). */
export function vatReturnSheets(d: VatReturnOut): Sheet[] {
  return [
    {
      name: 'VAT Return',
      title: `VAT Return ${d.year} Q${d.quarter} (${d.from} → ${d.until})`,
      headers: ['Item', 'Amount'],
      rows: [['Output VAT', decimalCell(d.output_vat)], ['Input VAT', decimalCell(d.input_vat)], ['Net payable', decimalCell(d.net_payable)], ['Direction', d.direction]],
    },
    {
      name: 'Transactions',
      title: 'VAT transactions',
      headers: ['Entry', 'Date', 'Source', 'Kind', 'VAT'],
      rows: d.transactions.map((t) => [t.entry_no, t.date, t.source_type, t.kind, decimalCell(t.vat)]),
    },
  ];
}
