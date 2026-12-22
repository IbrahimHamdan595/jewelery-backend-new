import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildDashboard, type DashboardOut } from '../../../src/core/dashboard.js';
import { readSnapshot, type Db } from '../../../src/db/client.js';
import { createTestDatabase } from '../../helpers/db.js';

// The recording comes from tools/ref/dash-oracle.sh: Python's frozen legacy_dashboard and its updated copy (P8, P9, open point 1) over
// Python's own test shop and an audit case, each on its own SQLite database. Node loads each case's tables into a fresh migrated database
// (no seed) and answers with buildDashboard at the case's `now`.

type Row = Record<string, unknown>;
type Case = { name: string; now: string; tables: Record<string, Row[]>; legacy: DashboardOut; updated: DashboardOut };
const oracle = JSON.parse(readFileSync(new URL('./dashboard-oracle.json', import.meta.url), 'utf8')) as { cases: Case[] };
const recorded = (name: string): Case => oracle.cases.find((c) => c.name === name)!;

type Planned = { why: string; expect: (py: DashboardOut) => DashboardOut };

const S8: Planned = {
  why: 'S8 (Phase 9): Node owes the invoice total less receipt allocations dated on or before as_of, over every non-VOID invoice; the shop sets amount_paid with no receipt (AR-5 PAID 100.00, AR-2 300.30, AR-4 0.01); Python owed total − amount_paid over OPEN/PARTIAL',
  // the oracle's with b0_30 +100.00, b31_60 +300.30, b61_90 +0.00, b90_plus +0.01, total +400.31
  expect: (py) => ({ ...py, receivables: { total: '3661.14', b0_30: '1610.10', b31_60: '800.80', b61_90: '250.25', b90_plus: '999.99' } }),
};
/** Node's answer, written out where it differs from the updated oracle (R2); every other case is equal. */
const PLANNED: Record<string, Planned> = { live: S8, override: S8 };

const P8_UNITS = 'P8, units: top sellers sum the kept quantity (Python counted lines)';
const P8_VOIDS = "P8, voids: one per voided order, the umbrella row with ref_type 'order' (Python counted every line's row too)";
const P9 = 'P9, profit: revenue less refunds and the order discount, cost with the stone (Python: neither)';
const OP1 = 'open point 1 (a): a partly refunded sale counts with what was kept (Python left it out)';
const SHOP = { top_sellers: P8_UNITS, profitability: P9 };
/** R3: the paths where the legacy and updated oracles may differ, per case, each with its finding. */
const LEGACY_VS_UPDATED: Record<string, Record<string, string>> = {
  live: SHOP,
  override: SHOP,
  dormant: {},
  audit: {
    ...SHOP,
    'loss_prevention.order_voids': P8_VOIDS,
    today_orders: OP1,
    today_revenue: OP1,
    week_revenue: OP1,
    chart_data: OP1,
    avg_invoice_value_today: OP1,
    gold_weight_sold_today_by_karat: OP1,
    gold_weight_sold_week_by_karat: OP1,
    making_charges_today: OP1,
    making_charges_week: OP1,
    'loss_prevention.excess_discount_orders': OP1,
  },
};

/** The leaf paths (`a.b.0.c`) where two JSON values differ. */
function differingLeaves(a: unknown, b: unknown, path = ''): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return [path];
  const [x, y] = [a as Row, b as Row];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => differingLeaves(x[k], y[k], path ? `${path}.${k}` : k));
}

/** order_items.line_no (nullable in Node, read by the tie-breaks) from the row's position within its order (R18). */
function numberLines(rows: Row[]): Row[] {
  const seen = new Map<unknown, number>();
  return rows.map((r) => {
    const n = (seen.get(r.order_id) ?? 0) + 1;
    seen.set(r.order_id, n);
    return { ...r, line_no: n };
  });
}

/** Loads one table over the columns both sides have, in Python's sorted_tables order (R18). */
async function load(db: Db, table: string, recordedRows: Row[]): Promise<void> {
  const rows = table === 'order_items' ? numberLines(recordedRows) : recordedRows;
  const { rows: columns } = await db.execute<{ column_name: string }>(
    sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`,
  );
  const node = new Set(columns.map((c) => c.column_name));
  const cols = sql.join(Object.keys(rows[0]!).filter((c) => node.has(c)).map((c) => sql.identifier(c)), sql`, `);
  const t = sql.identifier(table);
  await db.execute(sql`INSERT INTO ${t} (${cols}) SELECT ${cols} FROM json_populate_recordset(NULL::${t}, ${JSON.stringify(rows)}::json)`);
}

async function nodeDashboard(c: Case): Promise<DashboardOut> {
  const t = await createTestDatabase();
  try {
    for (const [table, rows] of Object.entries(c.tables)) await load(t.db, table, rows);
    return await readSnapshot(t.db, (tx) => buildDashboard(tx, Date.parse(c.now), { refreshMinutes: 15, alertFailureThreshold: 3 }));
  } finally {
    await t.close();
  }
}

const node: Record<string, DashboardOut> = {};
beforeAll(async () => {
  for (const c of oracle.cases) node[c.name] = await nodeDashboard(c);
}, 60_000);

describe('dashboard oracle: Python updated on purpose vs Node', () => {
  it('every planned difference names a recorded case and still differs from the oracle', () => {
    expect(oracle.cases.map((c) => c.name)).toEqual(['live', 'override', 'dormant', 'audit']);
    for (const [name, p] of Object.entries(PLANNED)) {
      const py = recorded(name).updated;
      expect(p.expect(py).receivables, `${name}: ${p.why}`).not.toEqual(py.receivables);
    }
    // R2's hand-worked oracle figures
    expect(recorded('live').updated.receivables).toEqual({ total: '3260.83', b0_30: '1510.10', b31_60: '500.50', b61_90: '250.25', b90_plus: '999.98' });
  });

  it("Node's dashboard equals the updated oracle on every case, apart from the planned S8 receivables", () => {
    for (const c of oracle.cases) expect(node[c.name], c.name).toEqual(PLANNED[c.name]?.expect(c.updated) ?? c.updated);
  });

  it('the legacy and updated oracles differ only where planned', () => {
    for (const c of oracle.cases) {
      const planned = LEGACY_VS_UPDATED[c.name]!;
      const under = (leaf: string) => Object.keys(planned).find((p) => leaf === p || leaf.startsWith(`${p}.`)) ?? `${leaf} (unplanned)`;
      const found = [...new Set(differingLeaves(c.legacy, c.updated).map(under))];
      expect(found.sort(), c.name).toEqual(Object.keys(planned).sort());
    }
  });

  it("the live case keeps Python's figures: today_orders 3, today_revenue 1234.86, avg 411.62, week 2065.34, previous week 1010.01, making 56.08, aging {2, 2, 3, 3}, dead stock 2, VAT 67.34 PAYABLE Q2 2026, cash 17891.06", () => {
    expect(node.live).toMatchObject({
      today_orders: 3,
      today_revenue: '1234.86',
      avg_invoice_value_today: '411.62',
      week_revenue: '2065.34',
      prev_week_revenue: '1010.01',
      making_charges_today: '56.08',
      inventory_aging: { d0_90: 2, d90_180: 2, d180_365: 3, d365_plus: 3 },
      dead_stock_count: 2,
      vat_position: { net_payable: '67.34', direction: 'PAYABLE', period_label: 'Q2 2026' },
      cash_bank_balance: '17891.06',
    });
  });

  it('P9 on the live case: gross profit 400.71, margin 23.38, per gram 11.59 (legacy 409.07, 23.76, 11.83)', () => {
    expect(node.live!.profitability).toMatchObject({ gross_profit: '400.71', gross_margin_pct: 23.38, profit_per_gram: '11.59' });
    expect(recorded('live').legacy.profitability).toMatchObject({ gross_profit: '409.07', gross_margin_pct: 23.76, profit_per_gram: '11.83' });
  });

  it('P8 on the live case: units RNG-21 4, CHN-18 4, COIN-24 4, BRC-22 1 (legacy 4, 3, 2, 1)', () => {
    const units = (d: DashboardOut) => d.top_sellers.map((s) => [s.code, s.units]);
    expect(units(node.live!)).toEqual([['RNG-21', 4], ['CHN-18', 4], ['COIN-24', 4], ['BRC-22', 1]]);
    expect(units(recorded('live').legacy)).toEqual([['RNG-21', 4], ['CHN-18', 3], ['COIN-24', 2], ['BRC-22', 1]]);
  });
});
