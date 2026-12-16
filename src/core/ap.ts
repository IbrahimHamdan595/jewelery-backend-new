import { asc, eq, sql } from 'drizzle-orm';
import { readSnapshot, type Db, type DbOrTx } from '../db/client.js';
import { supplierBalances, suppliers } from '../db/schema.js';
import { systemAccountIds } from './gl.js';
import { Dec, fixedHalfEven, toScale } from './money.js';
import { agingBucket, bucketsOut, daysBetween, emptyBuckets, runningStatement } from './subledger.js';

// Beirut calendar day of a timestamp column (G9)
const day = (col: string) => sql.raw(`(${col} AT TIME ZONE 'Asia/Beirut')::date`);
// a stored JSON null or array reads as no grams (R22), as reconcile does
const grams = (col: string) => sql.raw(`(CASE WHEN json_typeof(${col}) = 'object' THEN ${col} ELSE '{}'::json END)`);

type Side = { gl: string; subledger: string; matches: boolean };

/** AP and METAL_AP against the supplier balances: the accounts, one grouped read of the GL lines, one of the balances. */
export function verifyApControl(db: Db): Promise<{ ap: Side; metal_ap: { by_karat: Record<string, Side>; matches: boolean } }> {
  return readSnapshot(db, async (tx) => {
    const ids = await systemAccountIds(tx, ['AP', 'METAL_AP']);
    const { rows: gl } = await tx.execute<{ account_id: string; karat: string; cash: string; grams: string }>(sql`SELECT account_id, COALESCE(karat, '?') AS karat, sum(base_credit - base_debit) AS cash, sum(metal_credit_grams - metal_debit_grams) AS grams
        FROM gl_journal_lines
       WHERE account_id IN (${ids.AP}, ${ids.METAL_AP}) AND (account_id = ${ids.AP} OR metal_credit_grams <> 0 OR metal_debit_grams <> 0)
       GROUP BY account_id, COALESCE(karat, '?')`);
    const { rows: sub } = await tx.execute<{ unit: string; karat: string; balance: string }>(sql`SELECT unit::text AS unit, karat, sum(balance) AS balance FROM supplier_balances GROUP BY unit, karat`);
    const sum = (rows: { v: string }[]) => rows.reduce((s, r) => s.plus(r.v), new Dec(0));
    const glAp = fixedHalfEven(sum(gl.filter((r) => r.account_id === ids.AP).map((r) => ({ v: r.cash }))), 2);
    const subAp = fixedHalfEven(sum(sub.filter((r) => r.unit === 'CASH').map((r) => ({ v: r.balance }))), 2);
    const glMetal = new Map(gl.filter((r) => r.account_id === ids.METAL_AP).map((r) => [r.karat, r.grams]));
    const subMetal = new Map(sub.filter((r) => r.unit === 'GOLD').map((r) => [r.karat, r.balance]));
    const by_karat: Record<string, Side> = {};
    for (const k of [...new Set([...glMetal.keys(), ...subMetal.keys()])].sort()) {
      const g = fixedHalfEven(glMetal.get(k) ?? '0', 3);
      const s = fixedHalfEven(subMetal.get(k) ?? '0', 3);
      by_karat[k] = { gl: g, subledger: s, matches: g === s };
    }
    return { ap: { gl: glAp, subledger: subAp, matches: glAp === subAp }, metal_ap: { by_karat, matches: Object.values(by_karat).every((s) => s.matches) } };
  });
}

/**
 * The gold owed per supplier and karat as of a day (S8, R9): every GOLD balance row, less the owed grams of purchases after it, plus the gold
 * paid after it; non-zero results only. One statement whatever the number of suppliers.
 */
async function goldOwed(q: DbOrTx, asOf: string, supplierId?: string): Promise<Map<string, [string, string][]>> {
  const only = (col: string) => (supplierId === undefined ? sql`` : sql` AND ${sql.raw(col)} = ${supplierId}`);
  const { rows } = await q.execute<{ supplier_id: string; karat: string; grams: string }>(sql`SELECT supplier_id, karat, sum(g) AS grams FROM (
      SELECT supplier_id, karat, balance AS g FROM supplier_balances WHERE unit = 'GOLD'${only('supplier_id')}
      UNION ALL
      SELECT p.supplier_id, e.key, -(e.value::numeric - COALESCE((${grams('p.grams_paid_at_creation_by_karat')} ->> e.key)::numeric, 0))
        FROM supplier_purchases p, json_each_text(${grams('p.total_grams_due_by_karat')}) e
       WHERE ${day('p.occurred_at')} > ${asOf}::date${only('p.supplier_id')}
      UNION ALL
      SELECT supplier_id, karat::text, amount FROM supplier_payments
       WHERE unit = 'GOLD' AND ${day('paid_at')} > ${asOf}::date${only('supplier_id')}
    ) d GROUP BY supplier_id, karat HAVING sum(g) <> 0 ORDER BY supplier_id, karat`);
  const out = new Map<string, [string, string][]>();
  for (const r of rows) {
    const g = fixedHalfEven(r.grams, 3); // legacy grams JSON may hold more than 3 places; Python quantized
    if (!new Dec(g).isZero()) out.set(r.supplier_id, [...(out.get(r.supplier_id) ?? []), [r.karat, g]]);
  }
  return out;
}

export type AgingOut = {
  as_of: string;
  cash_buckets: Record<string, string>;
  cash_total: string;
  metal_owed_by_karat: Record<string, string>;
  by_supplier: Record<string, { name: string; cash_buckets: Record<string, string>; metal_by_karat: Record<string, string> }>;
};

/**
 * Aging as of a day (S8): three statements in one snapshot whatever the number of suppliers. The FIFO runs in SQL: the open purchases' running
 * total less the summed cash payments (one aggregated subquery, joined once) leaves what each purchase still owes. A NULL date counts on `as_of`.
 */
export function apAging(db: Db, asOf: string): Promise<AgingOut> {
  return readSnapshot(db, async (tx) => {
    const sups = await tx.select({ id: suppliers.id, name: suppliers.name }).from(suppliers).orderBy(asc(suppliers.createdAt), asc(suppliers.id));
    const { rows } = await tx.execute<{ supplier_id: string; day: string; owed: string }>(sql`SELECT q.supplier_id, q.day::text AS day, least(q.net, q.cum - COALESCE(pay.paid, 0)) AS owed
        FROM (SELECT supplier_id, COALESCE(${day('occurred_at')}, ${asOf}::date) AS day, total_cash_due - cash_paid_at_creation AS net, created_at, id,
                     sum(total_cash_due - cash_paid_at_creation) OVER (PARTITION BY supplier_id ORDER BY occurred_at, created_at, id) AS cum
                FROM supplier_purchases
               WHERE total_cash_due - cash_paid_at_creation > 0 AND COALESCE(${day('occurred_at')}, ${asOf}::date) <= ${asOf}::date) q
        LEFT JOIN (SELECT supplier_id, sum(amount) AS paid FROM supplier_payments
                    WHERE unit = 'CASH' AND COALESCE(${day('paid_at')}, ${asOf}::date) <= ${asOf}::date GROUP BY supplier_id) pay USING (supplier_id)
       WHERE q.cum - COALESCE(pay.paid, 0) > 0
       ORDER BY q.supplier_id, q.created_at, q.id`);
    const gold = await goldOwed(tx, asOf);
    const total = emptyBuckets();
    const per = new Map<string, ReturnType<typeof emptyBuckets>>();
    for (const r of rows) {
      const b = agingBucket(daysBetween(r.day, asOf));
      const mine = per.get(r.supplier_id) ?? emptyBuckets();
      per.set(r.supplier_id, mine);
      mine[b] = mine[b].plus(r.owed);
      total[b] = total[b].plus(r.owed);
    }
    const metal = new Map<string, Dec>();
    const by_supplier: AgingOut['by_supplier'] = {};
    for (const s of sups) {
      const mineGold = gold.get(s.id) ?? [];
      for (const [k, g] of mineGold) metal.set(k, (metal.get(k) ?? new Dec(0)).plus(g));
      by_supplier[s.id] = { name: s.name, cash_buckets: bucketsOut(per.get(s.id) ?? emptyBuckets()), metal_by_karat: Object.fromEntries(mineGold) };
    }
    const cash_buckets = bucketsOut(total);
    return {
      as_of: asOf,
      cash_buckets,
      cash_total: fixedHalfEven(Object.values(cash_buckets).reduce((s, v) => s.plus(v), new Dec(0)), 2), // R18: the rounded buckets, not Phase 9's rule
      metal_owed_by_karat: Object.fromEntries([...metal].map(([k, v]) => [k, toScale(v, 3)])),
      by_supplier,
    };
  });
}

export type StatementOut = {
  supplier_id: string; from: string; until: string; opening_cash_balance: string;
  events: { date: string; kind: 'purchase' | 'payment'; debit: string; credit: string; balance: string }[];
  closing_cash_balance: string;
  gold_owed_by_karat: Record<string, string>;
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A supplier's cash statement (S3): three statements in one snapshot. The opening is the net of purchases less cash payments before `from`
 * (each payment rounded half-even to 2 places, as Python's per-event quantize, R5); an event with no date counts on `from` (R19).
 */
export function supplierStatement(db: Db, supplierId: string, from: string, until: string): Promise<StatementOut> {
  return readSnapshot(db, async (tx) => {
    const { rows: open } = await tx.execute<{ kind: string; amount: string; n: string }>(sql`SELECT 'purchase' AS kind, COALESCE(sum(total_cash_due - cash_paid_at_creation), 0) AS amount, 1 AS n FROM supplier_purchases
       WHERE supplier_id = ${supplierId} AND ${day('occurred_at')} < ${from}::date
      UNION ALL
      SELECT 'payment', amount, count(*) FROM supplier_payments
       WHERE supplier_id = ${supplierId} AND unit = 'CASH' AND ${day('paid_at')} < ${from}::date GROUP BY amount`);
    const { rows: ev } = await tx.execute<{ date: string; kind: 'purchase' | 'payment'; amount: string }>(sql`SELECT COALESCE(${day('occurred_at')}, ${from}::date)::text AS date, 'purchase' AS kind, total_cash_due - cash_paid_at_creation AS amount, occurred_at, id
        FROM supplier_purchases WHERE supplier_id = ${supplierId} AND COALESCE(${day('occurred_at')}, ${from}::date) BETWEEN ${from}::date AND ${until}::date
      UNION ALL
      SELECT COALESCE(${day('paid_at')}, ${from}::date)::text, 'payment', amount, paid_at, id
        FROM supplier_payments WHERE supplier_id = ${supplierId} AND unit = 'CASH' AND COALESCE(${day('paid_at')}, ${from}::date) BETWEEN ${from}::date AND ${until}::date
      ORDER BY 4, 5`);
    const opening = fixedHalfEven(
      open.reduce((s, r) => s.plus(r.kind === 'purchase' ? r.amount : new Dec(fixedHalfEven(r.amount, 2)).times(r.n).neg()), new Dec(0)),
      2,
    );
    const events = ev
      .map((e) => ({ date: e.date, kind: e.kind, debit: e.kind === 'purchase' ? fixedHalfEven(e.amount, 2) : '0.00', credit: e.kind === 'payment' ? fixedHalfEven(e.amount, 2) : '0.00' }))
      .sort((a, b) => cmp(a.date, b.date) || cmp(a.kind, b.kind));
    const run = runningStatement(opening, events);
    const gold = (await goldOwed(tx, until, supplierId)).get(supplierId) ?? [];
    return { supplier_id: supplierId, from, until, opening_cash_balance: opening, events: run.events, closing_cash_balance: run.closing, gold_owed_by_karat: Object.fromEntries(gold) };
  });
}

/** Every supplier by name with its CASH owed (`'0'` with no CASH row) and its non-zero gold: one statement. */
export async function apBalances(db: Db): Promise<{ suppliers: { id: string; name: string; cash_owed: string; gold_owed_by_karat: Record<string, string> }[] }> {
  const rows = await readSnapshot(db, (tx) =>
    tx
      .select({ id: suppliers.id, name: suppliers.name, unit: supplierBalances.unit, karat: supplierBalances.karat, balance: supplierBalances.balance })
      .from(suppliers)
      .leftJoin(supplierBalances, eq(supplierBalances.supplierId, suppliers.id))
      .orderBy(asc(suppliers.name), asc(suppliers.id), asc(supplierBalances.unit), asc(supplierBalances.karat)),
  );
  const out = new Map<string, { id: string; name: string; cash_owed: string; gold_owed_by_karat: Record<string, string> }>();
  for (const r of rows) {
    const s = out.get(r.id) ?? { id: r.id, name: r.name, cash_owed: '0', gold_owed_by_karat: {} };
    out.set(r.id, s);
    if (r.unit === 'CASH') s.cash_owed = toScale(r.balance!, 3);
    else if (r.unit === 'GOLD' && !new Dec(r.balance!).isZero()) s.gold_owed_by_karat[r.karat!] = toScale(r.balance!, 3);
  }
  return { suppliers: [...out.values()] };
}
