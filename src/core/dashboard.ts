import { sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { apAging } from './ap.js';
import { arAging } from './ar.js';
import { beirutDate, localMidnightUtc } from './daterange.js';
import { isoformat } from './datetime-out.js';
import { currentRate, readRateRow, type StalenessConfig } from './gold-rate.js';
import { INVENTORY_EVENT } from './inventory-ledger.js';
import { KARAT_PURITY } from './karat.js';
import { Dec, fixedHalfEven, money } from './money.js';
import { ownedStock } from './pending-stock.js';
import { vatReturn, type VatReturnOut } from './vat.js';

/** Python's dash.Windows: Beirut days held as UTC [start, end), all from one clock read. */
export type DashboardWindows = { today: string; todayStart: string; todayEnd: string; weekStart: string; weekEnd: string; prevWeekStart: string; prevWeekEnd: string };

type KaratGrams = { karat: string; grams: number };
type Units = { on_hand_total: number; distinct_types: number };
type Buckets = { b0_30: string; b31_60: string; b61_90: string; b90_plus: string };

/** The payload in Python's _PAYLOAD_KEYS order: money as strings, grams, counts, units and the margin as numbers. */
export type DashboardOut = {
  today_orders: number;
  today_revenue: string;
  week_revenue: string;
  prev_week_revenue: string;
  gold_rate_24k: string | null;
  gold_rate_is_stale: boolean;
  gold_rate_fetched_at: string;
  chart_data: { date: string; revenue: string; is_today: boolean }[];
  top_sellers: { code: string; name: string; karat: string; units: number; revenue: string }[];
  gold_weight_sold_today_by_karat: KaratGrams[];
  gold_weight_sold_week_by_karat: KaratGrams[];
  avg_invoice_value_today: string;
  making_charges_today: string;
  making_charges_week: string;
  recent_orders: { id: string; order_number: string; status: string; total_usd: string; cashier: string; created_at: string }[];
  inventory: { pure_gold_by_karat: { karat: string; grams_remaining: number; lot_count: number }[]; coins: Units; ounces: Units; low_stock_alerts: number };
  inventory_value: { total_usd: string; pure_gold_usd: string; coins_usd: string; ounces_usd: string; products_usd: string; rate_24k: string; method: 'market' };
  inventory_aging: { d0_90: number; d90_180: number; d180_365: number; d365_plus: number };
  dead_stock_count: number;
  recent_purchases: { id: string; supplier: string; occurred_at: string | null; total_cash_due: string; item_count: number }[];
  receivables: { total: string } & Buckets;
  payables_aging: { cash_total: string } & Buckets & { metal_owed_by_karat: Record<string, number> };
  cash_bank_balance: string | null;
  vat_position: { net_payable: string; direction: VatReturnOut['direction']; period_label: string } | null;
  loss_prevention: { order_voids: number; rate_overrides: number; excess_discount_orders: number };
  profitability: { gross_profit: string; gross_margin_pct: number | null; profit_per_gram: string | null; since: string } | null;
};

const DAY_MS = 86_400_000;
const shift = (isoDate: string, days: number): string => new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
/** Python's money(q(x)): half-even to the cent, then money's text. */
const cents = (x: Dec | string): string => money(fixedHalfEven(x, 2));
const grams3 = (x: string): number => Number(fixedHalfEven(x, 3));

// open point 1 (a): a partly refunded sale counts with what was kept
const SOLD = ['COMPLETED', 'PARTIALLY_REFUNDED'];
const KEPT = sql.raw('(i.quantity - i.refunded_qty)');
// R5: only a line with a kept unit forms a row
const SOLD_LINES = sql`order_items i JOIN orders o ON o.id = i.order_id WHERE o.status IN ${SOLD} AND i.quantity > i.refunded_qty`;
const LIVE_PRODUCT = sql.raw(`is_active AND status NOT IN ('MELTED', 'INACTIVE')`);
// KARAT_PURITY as SQL (constants, never input)
const purity = (col: string) => sql.raw(`(CASE ${col} ${Object.entries(KARAT_PURITY).map(([k, p]) => `WHEN '${k}' THEN ${p}`).join(' ')} END)`);

/** Python's windows(): today is the Beirut date of now; the week is the 7 Beirut days ending today, the previous week the 7 before. */
export function dashboardWindows(nowMs: number): DashboardWindows {
  const today = beirutDate(new Date(nowMs));
  const [todayStart, todayEnd, weekStart, prevWeekStart] = [0, 1, -6, -13].map((n) => localMidnightUtc(shift(today, n))) as [string, string, string, string];
  return { today, todayStart, todayEnd, weekStart, weekEnd: todayEnd, prevWeekStart, prevWeekEnd: weekStart };
}

/** [SCALE] 6: orders and revenue per Beirut day over the 14 days, one GROUP BY (Python: 11 statements). */
async function sales(tx: Tx, w: DashboardWindows) {
  const { rows } = await tx.execute<{ day: string; orders: string; revenue: string }>(sql`
    SELECT (created_at AT TIME ZONE 'Asia/Beirut')::date::text AS day, count(*) AS orders, sum(total_usd) AS revenue
      FROM orders WHERE status IN ${SOLD} AND created_at >= ${w.prevWeekStart} AND created_at < ${w.todayEnd} GROUP BY 1`);
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const revenue = (n: number): string => byDay.get(shift(w.today, n))?.revenue ?? '0';
  const total = (days: number[]): Dec => days.reduce((s, n) => s.plus(revenue(n)), new Dec(0));
  const orders = Number(byDay.get(w.today)?.orders ?? 0);
  return {
    today_orders: orders,
    today_revenue: cents(revenue(0)),
    week_revenue: cents(total(range(-6, 0))),
    prev_week_revenue: cents(total(range(-13, -7))),
    chart_data: range(-6, 0).map((n) => ({ date: shift(w.today, n), revenue: cents(revenue(n)), is_today: n === 0 })),
    avg_invoice_value_today: orders === 0 ? '0.00' : cents(new Dec(revenue(0)).div(orders)),
  };
}

/** [SCALE] 6: grams per karat and making charges, today and this week, by kept units, one statement; karats in code-point order (R4). */
async function lineFigures(tx: Tx, w: DashboardWindows) {
  const today = sql`o.created_at >= ${w.todayStart}`;
  const { rows } = await tx.execute<{ karat: string; today_lines: string; grams_today: string; grams_week: string; making_today: string; making_week: string }>(sql`
    SELECT i.karat::text AS karat, count(*) FILTER (WHERE ${today}) AS today_lines,
           COALESCE(sum(i.weight_grams * ${KEPT}) FILTER (WHERE ${today}), 0) AS grams_today, sum(i.weight_grams * ${KEPT}) AS grams_week,
           COALESCE(sum(i.making_charge * ${KEPT}) FILTER (WHERE ${today}), 0) AS making_today, sum(i.making_charge * ${KEPT}) AS making_week
      FROM ${SOLD_LINES} AND o.created_at >= ${w.weekStart} AND o.created_at < ${w.weekEnd}
     GROUP BY i.karat ORDER BY i.karat::text COLLATE "C"`);
  const making = (pick: (r: (typeof rows)[number]) => string): string => cents(rows.reduce((s, r) => s.plus(pick(r)), new Dec(0)));
  return {
    today: rows.filter((r) => r.today_lines !== '0').map((r) => ({ karat: r.karat, grams: grams3(r.grams_today) })),
    week: rows.map((r) => ({ karat: r.karat, grams: grams3(r.grams_week) })),
    makingToday: making((r) => r.making_today),
    makingWeek: making((r) => r.making_week),
  };
}

/** P8: units are the kept quantity, revenue what was kept; from the week's start with no upper bound, as Python. */
async function topSellers(tx: Tx, w: DashboardWindows): Promise<DashboardOut['top_sellers']> {
  const { rows } = await tx.execute<{ code: string; name: string; karat: string; units: string; revenue: string }>(sql`
    SELECT i.product_code AS code, i.product_name AS name, i.karat::text AS karat, sum(${KEPT}) AS units, sum(i.final_price - i.refunded_amount) AS revenue
      FROM ${SOLD_LINES} AND o.created_at >= ${w.weekStart}
     GROUP BY i.product_code, i.product_name, i.karat
     ORDER BY units DESC, revenue DESC, i.product_code COLLATE "C", i.product_name COLLATE "C", i.karat::text COLLATE "C" LIMIT 5`);
  return rows.map((r) => ({ code: r.code, name: r.name, karat: r.karat, units: Number(r.units), revenue: cents(r.revenue) }));
}

/**
 * P9: the week's lines with a cost basis; revenue is the price kept less its share of the order's discount, cost the cost basis of the kept
 * units plus their stone. Margin and per-gram come from the unrounded gross (R16); `since` is the UTC date of the first such sale, as Python.
 */
async function profitability(tx: Tx, w: DashboardWindows): Promise<DashboardOut['profitability']> {
  const { rows: [r] } = await tx.execute<{ revenue: string | null; cost: string; grams: string; since: string }>(sql`
    SELECT sum((i.final_price - i.refunded_amount) * (100 - o.discount_percent) / 100) AS revenue,
           sum(i.cost_basis_usd * ${KEPT} / i.quantity + COALESCE(i.stone_cost_at_sale, 0) * ${KEPT}) AS cost,
           sum(i.weight_grams * ${KEPT}) AS grams, min(o.created_at) AS since
      FROM ${SOLD_LINES} AND o.created_at >= ${w.weekStart} AND o.created_at < ${w.weekEnd} AND i.cost_basis_usd IS NOT NULL`);
  if (!r || r.revenue === null) return null;
  const [revenue, grams] = [new Dec(r.revenue), new Dec(r.grams)];
  const gross = revenue.minus(r.cost);
  return {
    gross_profit: cents(gross),
    gross_margin_pct: revenue.isZero() ? null : Number(fixedHalfEven(gross.div(revenue).times(100), 2)),
    profit_per_gram: grams.isZero() ? null : cents(gross.div(grams)),
    since: isoformat(r.since).slice(0, 10),
  };
}

async function recentOrders(tx: Tx): Promise<DashboardOut['recent_orders']> {
  const { rows } = await tx.execute<{ id: string; order_number: string; status: string; total_usd: string; cashier: string; created_at: string }>(sql`
    SELECT o.id, o.order_number, o.status::text AS status, o.total_usd, u.name AS cashier, o.created_at
      FROM orders o JOIN users u ON u.id = o.cashier_id ORDER BY o.created_at DESC, o.id DESC LIMIT 5`);
  return rows.map((r) => ({ ...r, total_usd: cents(r.total_usd), created_at: isoformat(r.created_at) }));
}

async function lotsByKarat(tx: Tx): Promise<DashboardOut['inventory']['pure_gold_by_karat']> {
  const { rows } = await tx.execute<{ karat: string; grams: string; lots: string }>(sql`
    SELECT karat::text AS karat, sum(weight_remaining_grams) AS grams, count(*) AS lots FROM gold_lots WHERE NOT is_depleted GROUP BY karat ORDER BY karat::text COLLATE "C"`);
  return rows.map((r) => ({ karat: r.karat, grams_remaining: Number(r.grams), lot_count: Number(r.lots) }));
}

type StockRow = {
  history_rate: string | null; coins: string; coin_types: string; ounces: string; ounce_types: string; low_stock: string;
  d0_90: string; d90_180: string; d180_365: string; d365_plus: string; dead: string; pure_grams: string; coin_grams: string; ounce_grams: string; products_usd: string;
};

/**
 * [SCALE] 6: the stock counts, low stock, aging, dead stock, the valuation sums and the newest history rate (R15) in one statement of scalar
 * subqueries. The valuation and the coin and bar counts take what the shop owns, PENDING
 * orders' pieces included; low stock, aging and dead stock count what is on hand.
 * [SCALE] 9: the aging instants come from TypeScript; each bucket is counted on its own, so a lot with no date counts nowhere (R17).
 */
async function stockSums(tx: Tx, nowMs: number, rate24k: string): Promise<StockRow> {
  const [d91, d181, d366, dead] = [91, 181, 366, 365].map((d) => new Date(nowMs - d * DAY_MS).toISOString());
  // Python's three low-stock rules: at or under the minimum, active (and for a piece, not melted or inactive)
  const low = (table: string, more = '') => sql.raw(`(SELECT count(*) FROM ${table} WHERE is_active AND min_stock_qty IS NOT NULL AND on_hand_qty <= min_stock_qty${more})`);
  const { rows: [r] } = await tx.execute<StockRow>(sql`
    SELECT (SELECT rate_24k FROM gold_rate_history ORDER BY fetched_at DESC LIMIT 1) AS history_rate,
           (SELECT COALESCE(sum(owned_qty), 0) FROM ${ownedStock('coin_types')} t WHERE is_active) AS coins, (SELECT count(*) FROM coin_types WHERE is_active) AS coin_types,
           (SELECT COALESCE(sum(owned_qty), 0) FROM ${ownedStock('ounce_types')} t WHERE is_active) AS ounces, (SELECT count(*) FROM ounce_types WHERE is_active) AS ounce_types,
           ${low('coin_types')} + ${low('ounce_types')} + ${low('products', ` AND status NOT IN ('MELTED', 'INACTIVE')`)} AS low_stock,
           a.d0_90, a.d90_180, a.d180_365, a.d365_plus,
           (SELECT count(*) FROM products WHERE ${LIVE_PRODUCT} AND on_hand_qty > 0 AND created_at < ${dead}) AS dead,
           (SELECT COALESCE(sum(weight_remaining_grams * ${purity('karat')}), 0) FROM gold_lots WHERE NOT is_depleted) AS pure_grams,
           (SELECT COALESCE(sum(owned_qty * weight_grams * ${purity('karat')}), 0) FROM ${ownedStock('coin_types')} t WHERE is_active) AS coin_grams,
           (SELECT COALESCE(sum(owned_qty * weight_grams * ${purity('karat')}), 0) FROM ${ownedStock('ounce_types')} t WHERE is_active) AS ounce_grams,
           (SELECT COALESCE(sum(owned_qty * COALESCE(cost_basis_usd, weight_grams * ${purity('karat')} * ${rate24k}::numeric)), 0)
              FROM ${ownedStock('products')} p WHERE is_active AND status <> 'INACTIVE') AS products_usd
      FROM (SELECT count(*) FILTER (WHERE at > ${d91}) AS d0_90, count(*) FILTER (WHERE at <= ${d91} AND at > ${d181}) AS d90_180,
                   count(*) FILTER (WHERE at <= ${d181} AND at > ${d366}) AS d180_365, count(*) FILTER (WHERE at <= ${d366}) AS d365_plus
              FROM (SELECT acquired_at AS at FROM gold_lots WHERE NOT is_depleted
                    UNION ALL SELECT created_at FROM products WHERE ${LIVE_PRODUCT} AND on_hand_qty > 0) s) a`);
  return r!;
}

/** Python's market valuation: the total is the rounded sum of the unrounded parts. R21: a piece counts at its cost basis without its stone. */
function valuation(s: StockRow, rate24k: string): DashboardOut['inventory_value'] {
  const [pure, coins, ounces] = [s.pure_grams, s.coin_grams, s.ounce_grams].map((g) => new Dec(g).times(rate24k)) as [Dec, Dec, Dec];
  const total = pure.plus(coins).plus(ounces).plus(s.products_usd);
  return {
    total_usd: cents(total), pure_gold_usd: cents(pure), coins_usd: cents(coins), ounces_usd: cents(ounces), products_usd: cents(s.products_usd), rate_24k: cents(rate24k),
    method: 'market',
  };
}

async function recentPurchases(tx: Tx): Promise<DashboardOut['recent_purchases']> {
  const { rows } = await tx.execute<{ id: string; supplier: string | null; occurred_at: string | null; total_cash_due: string; item_count: string }>(sql`
    SELECT p.id, s.name AS supplier, p.occurred_at, p.total_cash_due, (SELECT count(*) FROM supplier_purchase_items it WHERE it.purchase_id = p.id) AS item_count
      FROM supplier_purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id ORDER BY p.occurred_at DESC NULLS LAST, p.id DESC LIMIT 5`);
  return rows.map((r) => ({
    id: r.id, supplier: r.supplier ?? '—', occurred_at: r.occurred_at === null ? null : isoformat(r.occurred_at), total_cash_due: cents(r.total_cash_due), item_count: Number(r.item_count),
  }));
}

async function receivables(tx: Tx, today: string): Promise<DashboardOut['receivables']> {
  const a = await arAging(tx, today);
  return { total: money(a.grand_total), b0_30: money(a.totals['0_30']), b31_60: money(a.totals['31_60']), b61_90: money(a.totals['61_90']), b90_plus: money(a.totals['90_plus']) };
}

async function payables(tx: Tx, today: string): Promise<DashboardOut['payables_aging']> {
  const a = await apAging(tx, today);
  const c = a.cash_buckets;
  return {
    cash_total: money(a.cash_total), b0_30: money(c['0_30']!), b31_60: money(c['31_60']!), b61_90: money(c['61_90']!), b90_plus: money(c['90_plus']!),
    metal_owed_by_karat: Object.fromEntries(Object.entries(a.metal_owed_by_karat).map(([k, g]) => [k, Number(g)])), // grams, not money: a number
  };
}

/** [SCALE] 7: the GL is live once it holds an entry; then the cash over active bank accounts and the quarter's VAT, else both null. */
async function glTiles(tx: Tx, today: string): Promise<Pick<DashboardOut, 'cash_bank_balance' | 'vat_position'>> {
  const { rows: [r] } = await tx.execute<{ live: boolean; cash: string }>(sql`
    SELECT EXISTS (SELECT 1 FROM gl_journal_entries) AS live,
           (SELECT COALESCE(sum(l.base_debit - l.base_credit), 0) FROM gl_journal_lines l JOIN bank_accounts b ON b.gl_account_id = l.account_id WHERE b.is_active) AS cash`);
  if (!r?.live) return { cash_bank_balance: null, vat_position: null };
  const [year, quarter] = [Number(today.slice(0, 4)), Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1];
  const vat = await vatReturn(tx, year, quarter);
  return { cash_bank_balance: cents(r.cash), vat_position: { net_payable: money(vat.net_payable), direction: vat.direction, period_label: `Q${quarter} ${year}` } };
}

/** The week's voids (one per order: the umbrella row, P8), rate overrides and sales over the discount limit (0 with no settings row), one statement. */
async function lossPrevention(tx: Tx, w: DashboardWindows): Promise<DashboardOut['loss_prevention']> {
  const inWeek = (col: string) => sql`${sql.raw(col)} >= ${w.weekStart} AND ${sql.raw(col)} < ${w.weekEnd}`;
  const { rows: [r] } = await tx.execute<{ voids: string; overrides: string; excess: string }>(sql`
    SELECT (SELECT count(*) FROM inventory_ledger WHERE event_type = ${INVENTORY_EVENT.ORDER_VOID} AND ref_type = 'order' AND ${inWeek('occurred_at')}) AS voids,
           (SELECT count(*) FROM inventory_ledger WHERE event_type = ${INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET} AND ${inWeek('occurred_at')}) AS overrides,
           (SELECT count(*) FROM orders WHERE status IN ${SOLD} AND ${inWeek('created_at')}
               AND discount_percent > COALESCE((SELECT max_discount_percent FROM settings LIMIT 1), 0)) AS excess`);
  return { order_voids: Number(r!.voids), rate_overrides: Number(r!.overrides), excess_discount_orders: Number(r!.excess) };
}

/** Python's dashboard as of `nowMs`, every statement on `tx` (call it inside one readSnapshot): a fixed number whatever the shop's size. 503 with no rate. */
export async function buildDashboard(tx: Tx, nowMs: number, gold: StalenessConfig): Promise<DashboardOut> {
  const w = dashboardWindows(nowMs);
  const rate = currentRate(await readRateRow(tx), gold, nowMs);
  const s = await sales(tx, w);
  const lines = await lineFigures(tx, w);
  const top_sellers = await topSellers(tx, w);
  const profit = await profitability(tx, w);
  const recent_orders = await recentOrders(tx);
  const pure_gold_by_karat = await lotsByKarat(tx);
  const stock = await stockSums(tx, nowMs, rate.rate24k);
  const recent_purchases = await recentPurchases(tx);
  const ar = await receivables(tx, w.today);
  const ap = await payables(tx, w.today);
  const gl = await glTiles(tx, w.today);
  const loss_prevention = await lossPrevention(tx, w);
  return {
    today_orders: s.today_orders,
    today_revenue: s.today_revenue,
    week_revenue: s.week_revenue,
    prev_week_revenue: s.prev_week_revenue,
    gold_rate_24k: stock.history_rate === null ? null : cents(stock.history_rate),
    gold_rate_is_stale: rate.isStale,
    gold_rate_fetched_at: isoformat(rate.fetchedAt),
    chart_data: s.chart_data,
    top_sellers,
    gold_weight_sold_today_by_karat: lines.today,
    gold_weight_sold_week_by_karat: lines.week,
    avg_invoice_value_today: s.avg_invoice_value_today,
    making_charges_today: lines.makingToday,
    making_charges_week: lines.makingWeek,
    recent_orders,
    inventory: {
      pure_gold_by_karat,
      coins: { on_hand_total: Number(stock.coins), distinct_types: Number(stock.coin_types) },
      ounces: { on_hand_total: Number(stock.ounces), distinct_types: Number(stock.ounce_types) },
      low_stock_alerts: Number(stock.low_stock),
    },
    inventory_value: valuation(stock, rate.rate24k),
    inventory_aging: { d0_90: Number(stock.d0_90), d90_180: Number(stock.d90_180), d180_365: Number(stock.d180_365), d365_plus: Number(stock.d365_plus) },
    dead_stock_count: Number(stock.dead),
    recent_purchases,
    receivables: ar,
    payables_aging: ap,
    cash_bank_balance: gl.cash_bank_balance,
    vat_position: gl.vat_position,
    loss_prevention,
    profitability: profit,
  };
}
