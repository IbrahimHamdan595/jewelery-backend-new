import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { daysBetween } from './subledger.js';
import { Dec, fixedHalfEven } from './money.js';
import { INVENTORY_KEYS, incomeStatement, MONEY_AP_KEYS } from './statements.js';
import { trialBalance } from './gl-reports.js';

type Ratio<T> = { value: string | null } & T;
export type KpiReport = {
  start: string;
  end: string;
  days: number;
  dsi: Ratio<{ avg_inventory: string; cogs: string }>;
  inventory_turnover: Ratio<{ avg_inventory: string; cogs: string }>;
  dpo: Ratio<{ avg_ap: string; cogs: string }>;
  gross_margin: Ratio<{ gross_profit: string; revenue: string }>;
  net_margin: Ratio<{ net_profit: string; revenue: string }>;
  metal_turnover: Ratio<{ avg_metal_grams: string; metal_cogs_grams: string }>;
  dso: Ratio<{ avg_ar: string; credit_sales: string }>;
  ccc: Ratio<{ dso: string | null; dsi: string | null; dpo: string | null }>;
  current_ratio: Ratio<{ current_assets: string; current_liabilities: string }>;
  quick_ratio: Ratio<{ current_assets: string; inventory: string; current_liabilities: string }>;
};

type Snapshot = { inventory: Dec; ar: Dec; ap: Dec; metalGrams: Dec; currentAssets: Dec; currentLiabilities: Dec };

const q2 = (x: Dec | string): string => fixedHalfEven(x, 2);
const q2n = (x: Dec | null): string | null => (x === null ? null : q2(x));
/** Python's _div: null on a zero denominator. */
const div = (n: Dec, d: Dec): Dec | null => (d.isZero() ? null : n.div(d));
const times = (x: Dec | null, k: number): Dec | null => (x === null ? null : x.times(k));
const avg = (a: Dec, b: Dec): Dec => a.plus(b).div(2);

const EMPTY: Snapshot = { inventory: new Dec(0), ar: new Dec(0), ap: new Dec(0), metalGrams: new Dec(0), currentAssets: new Dec(0), currentLiabilities: new Dec(0) };

/** Balances as of a day, grouped for the KPI inputs (Python's _snapshot): one statement. */
async function snapshot(q: DbOrTx, asOf: string): Promise<Snapshot> {
  const s = { ...EMPTY };
  for (const a of (await trialBalance(q, asOf)).accounts) {
    const net = new Dec(a.base_debit).minus(a.base_credit);
    if (a.type === 'ASSET') {
      s.currentAssets = s.currentAssets.plus(net);
      if (a.system_key !== null && INVENTORY_KEYS.includes(a.system_key)) {
        s.inventory = s.inventory.plus(net);
        for (const m of Object.values(a.metal_by_karat)) s.metalGrams = s.metalGrams.plus(m.net_grams);
      }
      if (a.system_key === 'AR') s.ar = s.ar.plus(net);
    } else if (a.type === 'LIABILITY') {
      s.currentLiabilities = s.currentLiabilities.minus(net);
      if (a.system_key !== null && MONEY_AP_KEYS.includes(a.system_key)) s.ap = s.ap.minus(net);
    }
  }
  return s;
}

/** [SCALE] In-window flows by entry_date (Python's _flows): credit sales (AR debits) and metal COGS grams, one statement. */
async function flows(q: DbOrTx, start: string, end: string): Promise<{ creditSales: Dec; metalCogsGrams: Dec }> {
  const { rows: [r] } = await q.execute<{ credit_sales: string; metal_cogs_grams: string }>(sql`SELECT
      COALESCE(sum(l.base_debit) FILTER (WHERE a.system_key = 'AR'), 0) AS credit_sales,
      COALESCE(sum(l.metal_debit_grams - l.metal_credit_grams) FILTER (WHERE a.system_key = 'METAL_COGS'), 0) AS metal_cogs_grams
    FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id JOIN gl_accounts a ON a.id = l.account_id
    WHERE e.entry_date >= ${start} AND e.entry_date <= ${end}`);
  return { creditSales: new Dec(r!.credit_sales), metalCogsGrams: new Dec(r!.metal_cogs_grams) };
}

/** The day before `start`; nothing predates year 1, so the first day has an empty opening (R8). */
async function opening(q: DbOrTx, start: string): Promise<Snapshot> {
  if (start === '0001-01-01') return EMPTY;
  return snapshot(q, new Date(Date.parse(`${start}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10));
}

/** [SCALE] Python's compute_kpis in four statements: two trial balances, the flows, the income statement. */
export async function computeKpis(q: DbOrTx, start: string, end: string): Promise<KpiReport> {
  const days = daysBetween(start, end) + 1;
  const open = await opening(q, start);
  const close = await snapshot(q, end);
  const { creditSales, metalCogsGrams } = await flows(q, start, end);
  const pnl = await incomeStatement(q, start, end);
  const [cogs, revenue] = [new Dec(pnl.cogs), new Dec(pnl.revenue)];
  const [avgInv, avgAp, avgAr, avgMetal] = [avg(open.inventory, close.inventory), avg(open.ap, close.ap), avg(open.ar, close.ar), avg(open.metalGrams, close.metalGrams)];
  const dsi = times(div(avgInv, cogs), days);
  const dpo = times(div(avgAp, cogs), days);
  const dso = times(div(avgAr, creditSales), days);
  const ccc = dso !== null && dsi !== null && dpo !== null ? dso.plus(dsi).minus(dpo) : null;
  const margin = (n: string) => q2n(times(div(new Dec(n), revenue), 100));
  const [assets, liabilities] = [q2(close.currentAssets), q2(close.currentLiabilities)];
  return {
    start, end, days,
    dsi: { value: q2n(dsi), avg_inventory: q2(avgInv), cogs: pnl.cogs },
    inventory_turnover: { value: q2n(div(cogs, avgInv)), avg_inventory: q2(avgInv), cogs: pnl.cogs },
    dpo: { value: q2n(dpo), avg_ap: q2(avgAp), cogs: pnl.cogs },
    gross_margin: { value: margin(pnl.gross_profit), gross_profit: pnl.gross_profit, revenue: pnl.revenue },
    net_margin: { value: margin(pnl.net_profit), net_profit: pnl.net_profit, revenue: pnl.revenue },
    metal_turnover: { value: q2n(div(metalCogsGrams, avgMetal)), avg_metal_grams: fixedHalfEven(avgMetal, 3), metal_cogs_grams: fixedHalfEven(metalCogsGrams, 3) },
    dso: { value: q2n(dso), avg_ar: q2(avgAr), credit_sales: q2(creditSales) },
    ccc: { value: q2n(ccc), dso: q2n(dso), dsi: q2n(dsi), dpo: q2n(dpo) },
    current_ratio: { value: q2n(div(close.currentAssets, close.currentLiabilities)), current_assets: assets, current_liabilities: liabilities },
    quick_ratio: {
      value: q2n(div(close.currentAssets.minus(close.inventory), close.currentLiabilities)),
      current_assets: assets, inventory: q2(close.inventory), current_liabilities: liabilities,
    },
  };
}
