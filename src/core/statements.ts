import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { compareCodePoints } from './canonical.js';
import { SOURCE } from './gl.js';
import { total } from './gl-lines.js';
import { trialBalance, type TrialBalanceAccount } from './gl-reports.js';
import { Dec, fixedHalfEven } from './money.js';

/** Cost of goods sold; STONE_COGS since G7 (Python filed it under operating expenses). */
export const COGS_KEYS: readonly string[] = ['METAL_COGS', 'MAKING_COGS', 'STONE_COGS'];
/** Realized FX, reported as "Other income/(expense)" below operating profit. */
export const OTHER_KEYS: readonly string[] = ['FX_GAIN', 'FX_LOSS'];
/** Stock; STONE_INVENTORY since open point 2. */
export const INVENTORY_KEYS: readonly string[] = ['METAL_INVENTORY', 'PRODUCT_INVENTORY', 'STONE_INVENTORY'];
export const MONEY_AP_KEYS: readonly string[] = ['AP', 'VENDOR_AP'];
export const CASH_FLOW_CATEGORIES = [
  { key: 'sales', label: 'Sales & receipts' },
  { key: 'purchases', label: 'Supplier & purchase payments' },
  { key: 'expenses', label: 'Operating expenses paid' },
  { key: 'tax', label: 'Tax' },
  { key: 'owner', label: 'Owner / equity' },
  { key: 'transfers', label: 'Transfers' },
  { key: 'other', label: 'Other' },
] as const;
type CategoryKey = (typeof CASH_FLOW_CATEGORIES)[number]['key'];
const PURCHASE_KEYS: readonly string[] = ['AP', 'VENDOR_AP', 'METAL_AP', ...INVENTORY_KEYS];

export type StatementLine = { code: string; name: string; system_key: string | null; amount: string };

export type IncomeStatement = {
  start: string;
  end: string;
  revenue_lines: StatementLine[];
  cogs_lines: StatementLine[];
  opex_lines: StatementLine[];
  other_lines: StatementLine[];
  revenue: string;
  cogs: string;
  gross_profit: string;
  operating_expenses: string;
  operating_profit: string;
  other_income_expense: string;
  net_profit: string;
};

export type BalanceSheet = {
  as_of: string;
  all_current: true;
  asset_lines: StatementLine[];
  liability_lines: StatementLine[];
  equity_lines: StatementLine[];
  total_assets: string;
  total_liabilities: string;
  total_equity: string;
  balanced: boolean;
  metal_position: { karat: string; net_grams: string }[];
};

export type CashFlow = {
  start: string;
  end: string;
  opening_cash: string;
  closing_cash: string;
  categories: { key: CategoryKey; label: string; amount: string }[];
  net_change: string;
  reconciles: boolean;
};

const q2 = (x: Dec | string): string => fixedHalfEven(x, 2);
const isIn = (keys: readonly string[], key: string | null): boolean => key !== null && keys.includes(key);
/** Python's running sum of the printed amounts, quantized. */
const sumLines = (lines: StatementLine[]): string => q2(total(lines.map((l) => l.amount)));

type PnlRow = { code: string; name: string; system_key: string | null; type: string; debit: string; credit: string };
type PnlSection = 'revenue' | 'cogs' | 'opex' | 'other';

function pnlSection(r: PnlRow): [PnlSection, Dec] {
  const creditNet = new Dec(r.credit).minus(r.debit);
  // Python signs income credit − debit and expense −(debit − credit): the same figure
  if (isIn(OTHER_KEYS, r.system_key)) return ['other', creditNet];
  if (r.type === 'INCOME') return ['revenue', creditNet];
  return [isIn(COGS_KEYS, r.system_key) ? 'cogs' : 'opex', creditNet.neg()];
}

/** [SCALE] Base sums per INCOME/EXPENSE account over [start, end], the year-close entry left out: one statement. */
export async function incomeStatement(q: DbOrTx, start: string, end: string): Promise<IncomeStatement> {
  // shortcut: sums the window's lines per request; add period balances past ~1M lines a year
  const { rows } = await q.execute<PnlRow>(sql`SELECT a.code, a.name, a.system_key, a.type::text AS type, sum(l.base_debit) AS debit, sum(l.base_credit) AS credit
    FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE e.entry_date >= ${start} AND e.entry_date <= ${end} AND e.source_type <> ${SOURCE.YEAR_CLOSE} AND a.type IN ('INCOME', 'EXPENSE')
    GROUP BY a.id ORDER BY a.code COLLATE "C"`);
  const s: Record<PnlSection, StatementLine[]> = { revenue: [], cogs: [], opex: [], other: [] };
  for (const r of rows) {
    const [section, amount] = pnlSection(r);
    s[section].push({ code: r.code, name: r.name, system_key: r.system_key, amount: q2(amount) });
  }
  const [revenue, cogs, opex, other] = [sumLines(s.revenue), sumLines(s.cogs), sumLines(s.opex), sumLines(s.other)];
  const gross = q2(new Dec(revenue).minus(cogs));
  const operating = q2(new Dec(gross).minus(opex));
  return {
    start, end,
    revenue_lines: s.revenue, cogs_lines: s.cogs, opex_lines: s.opex, other_lines: s.other,
    revenue, cogs, gross_profit: gross, operating_expenses: opex, operating_profit: operating,
    other_income_expense: other, net_profit: q2(new Dec(operating).plus(other)),
  };
}

const bsLine = (a: TrialBalanceAccount, amount: Dec): StatementLine => ({ code: a.code, name: a.name, system_key: a.system_key, amount: q2(amount) });

/** G7: METAL_CLEARING's grams are the other side of grams bought for money, not metal held. */
function addGrams(grams: Map<string, Dec>, a: TrialBalanceAccount): void {
  if (a.system_key === 'METAL_CLEARING') return;
  for (const [k, m] of Object.entries(a.metal_by_karat)) grams.set(k, (grams.get(k) ?? new Dec(0)).plus(m.net_grams));
}

/** [SCALE] Assets against liabilities and equity as of `asOf`, from the trial balance (one statement). */
export async function balanceSheet(q: DbOrTx, asOf: string): Promise<BalanceSheet> {
  const tb = await trialBalance(q, asOf);
  const assets: StatementLine[] = [];
  const liabilities: StatementLine[] = [];
  const equity: StatementLine[] = [];
  const grams = new Map<string, Dec>();
  let earnings = new Dec(0);
  for (const a of tb.accounts) {
    const debitNet = new Dec(a.base_debit).minus(a.base_credit);
    if (a.type === 'ASSET') {
      assets.push(bsLine(a, debitNet));
      addGrams(grams, a);
    } else if (a.type === 'LIABILITY') liabilities.push(bsLine(a, debitNet.neg()));
    else if (a.type === 'EQUITY') equity.push(bsLine(a, debitNet.neg()));
    else earnings = earnings.minus(debitNet); // INCOME and EXPENSE: not closed until the year close
  }
  const netIncome = q2(earnings);
  const totalEquity = q2(total([...equity.map((l) => l.amount), netIncome]));
  equity.push({ code: '—', name: 'Current-period earnings', system_key: 'CURRENT_EARNINGS', amount: netIncome });
  const [totalAssets, totalLiabilities] = [sumLines(assets), sumLines(liabilities)];
  return {
    as_of: asOf, all_current: true,
    asset_lines: assets, liability_lines: liabilities, equity_lines: equity,
    total_assets: totalAssets, total_liabilities: totalLiabilities, total_equity: totalEquity,
    balanced: totalAssets === q2(new Dec(totalLiabilities).plus(totalEquity)),
    metal_position: [...grams]
      .filter(([, g]) => !g.isZero())
      .sort(([x], [y]) => compareCodePoints(x, y))
      .map(([karat, g]) => ({ karat, net_grams: fixedHalfEven(g, 3) })),
  };
}

/** Python's _counterpart_category; `type` is null when the entry has no non-cash line. */
function category(type: string | null, key: string | null): CategoryKey {
  if (type === null) return 'transfers';
  if (type === 'INCOME' || key === 'AR') return 'sales';
  if (isIn(PURCHASE_KEYS, key)) return 'purchases';
  if (key === 'VAT_PAYABLE' || key === 'VAT_RECEIVABLE') return 'tax';
  if (type === 'EXPENSE') return 'expenses';
  if (type === 'EQUITY') return 'owner';
  return 'other';
}

/**
 * [SCALE] Direct cash flow over [start, end] in two statements; the cash accounts are every bank_accounts row. G7: cash
 * lines count at base (USD), so `reconciles` holds with LBP cash. Each cash entry goes to its dominant non-cash line's
 * category (largest base amount, then lowest line_no).
 */
export async function cashFlow(q: DbOrTx, start: string, end: string): Promise<CashFlow> {
  // shortcut: opening and closing sum every cash line ever posted; add period balances past ~1M cash lines
  const { rows: [bal] } = await q.execute<{ opening: string; closing: string }>(sql`SELECT
      COALESCE(sum(l.base_debit - l.base_credit) FILTER (WHERE e.entry_date < ${start}), 0) AS opening,
      COALESCE(sum(l.base_debit - l.base_credit) FILTER (WHERE e.entry_date <= ${end}), 0) AS closing
    FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
    WHERE l.account_id IN (SELECT gl_account_id FROM bank_accounts)`);
  const { rows } = await q.execute<{ type: string | null; system_key: string | null; amount: string }>(sql`WITH w AS (
      SELECT l.entry_id, l.line_no, l.account_id, l.base_debit - l.base_credit AS net, l.account_id IN (SELECT gl_account_id FROM bank_accounts) AS cash
      FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
      WHERE e.entry_date >= ${start} AND e.entry_date <= ${end}
    ), dominant AS (
      SELECT DISTINCT ON (entry_id) entry_id, account_id FROM w
      WHERE NOT cash AND entry_id IN (SELECT entry_id FROM w WHERE cash)
      ORDER BY entry_id, abs(net) DESC, line_no
    )
    SELECT a.type::text AS type, a.system_key, sum(w.net) AS amount
    FROM w LEFT JOIN dominant d ON d.entry_id = w.entry_id LEFT JOIN gl_accounts a ON a.id = d.account_id
    WHERE w.cash
    GROUP BY a.type, a.system_key`);
  const totals = new Map<CategoryKey, Dec>();
  for (const r of rows) {
    const key = category(r.type, r.system_key);
    totals.set(key, (totals.get(key) ?? new Dec(0)).plus(r.amount));
  }
  const netChange = q2(total([...totals.values()]));
  const [opening, closing] = [q2(bal!.opening), q2(bal!.closing)];
  return {
    start, end, opening_cash: opening, closing_cash: closing,
    categories: CASH_FLOW_CATEGORIES.flatMap(({ key, label }) => {
      const t = totals.get(key);
      return t && !t.isZero() ? [{ key, label, amount: q2(t) }] : [];
    }),
    net_change: netChange,
    reconciles: q2(new Dec(opening).plus(netChange)) === closing,
  };
}
