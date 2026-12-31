import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { Dec, type DecInput } from './money.js';

export type UnitDrift = { kind: 'COIN' | 'OUNCE'; id: string; code: string; name_en: string; stored: number; computed: number; drift: number };
export type SupplierDrift = { supplier_id: string; unit: 'CASH' | 'GOLD'; karat: string | null; stored: string; computed: string; drift: string; supplier_name: string };

// Every source of a coin or bar quantity change; an order item counts quantity - refunded_qty (I5), a VOIDED order restores all of it.
const UNIT_DRIFTS_SQL = sql`
WITH moves AS (
  SELECT 'COIN' AS kind, coin_type_id AS id, quantity::bigint AS n FROM supplier_purchase_items WHERE item_kind = 'COIN'
  UNION ALL SELECT 'OUNCE', ounce_type_id, quantity FROM supplier_purchase_items WHERE item_kind = 'OUNCE'
  UNION ALL SELECT 'COIN', coin_type_id, quantity FROM walkin_buybacks WHERE kind = 'COIN'
  UNION ALL SELECT 'OUNCE', ounce_type_id, quantity FROM walkin_buybacks WHERE kind = 'OUNCE'
  UNION ALL SELECT 'COIN', target_id, delta::bigint FROM manual_adjustments WHERE target_type = 'COIN_STOCK'
  UNION ALL SELECT 'OUNCE', target_id, delta::bigint FROM manual_adjustments WHERE target_type = 'OUNCE_STOCK'
  UNION ALL SELECT 'COIN', i.coin_type_id, -(i.quantity - i.refunded_qty) FROM order_items i JOIN orders o ON o.id = i.order_id
            WHERE i.item_kind = 'COIN' AND o.status NOT IN ('VOIDED', 'CANCELLED')
  UNION ALL SELECT 'OUNCE', i.ounce_type_id, -(i.quantity - i.refunded_qty) FROM order_items i JOIN orders o ON o.id = i.order_id
            WHERE i.item_kind = 'OUNCE' AND o.status NOT IN ('VOIDED', 'CANCELLED')),
units AS (SELECT 'COIN' AS kind, id, code, name_en, on_hand_qty FROM coin_types
          UNION ALL SELECT 'OUNCE', id, code, name_en, on_hand_qty FROM ounce_types)
SELECT u.kind, u.id, u.code, u.name_en, u.on_hand_qty AS stored, COALESCE(sum(m.n), 0)::bigint AS computed
FROM units u LEFT JOIN moves m ON m.kind = u.kind AND m.id = u.id
GROUP BY u.kind, u.id, u.code, u.name_en, u.on_hand_qty
HAVING u.on_hand_qty <> COALESCE(sum(m.n), 0)
ORDER BY u.kind, u.code COLLATE "C"`;

/** Coins and bars whose stored quantity differs from what their history implies (drift = stored - computed). One statement. */
export async function unitDrifts(q: DbOrTx): Promise<UnitDrift[]> {
  const { rows } = await q.execute<Omit<UnitDrift, 'drift' | 'computed'> & { computed: string }>(UNIT_DRIFTS_SQL); // bigint comes back as text
  return rows.map((r) => {
    const computed = Number(r.computed);
    return { ...r, computed, drift: r.stored - computed };
  });
}

// json_each_text fails on a stored JSON null or array, so only objects are read (R13); unit is text on both sides of the join
const SUPPLIER_DRIFTS_SQL = sql`
WITH expected AS (
  SELECT supplier_id, 'CASH' AS unit, '' AS karat, total_cash_due - cash_paid_at_creation AS amt FROM supplier_purchases
  UNION ALL
  SELECT p.supplier_id, 'GOLD', e.key, e.value::numeric - COALESCE((p.grams_paid_at_creation_by_karat ->> e.key)::numeric, 0)
    FROM supplier_purchases p,
         json_each_text(CASE WHEN json_typeof(p.total_grams_due_by_karat) = 'object' THEN p.total_grams_due_by_karat ELSE '{}'::json END) e
  UNION ALL
  SELECT supplier_id, unit::text, CASE unit WHEN 'CASH' THEN '' ELSE COALESCE(karat::text, '') END, -amount FROM supplier_payments),
agg AS (SELECT supplier_id, unit, karat, sum(amt) AS amt FROM expected GROUP BY supplier_id, unit, karat)
SELECT COALESCE(a.supplier_id, b.supplier_id) AS supplier_id, COALESCE(a.unit, b.unit::text) AS unit, COALESCE(a.karat, b.karat) AS karat,
       COALESCE(b.balance, 0) AS stored, COALESCE(a.amt, 0) AS computed, COALESCE(s.name, '?') AS supplier_name
FROM agg a
FULL JOIN supplier_balances b ON b.supplier_id = a.supplier_id AND b.unit::text = a.unit AND b.karat = a.karat
LEFT JOIN suppliers s ON s.id = COALESCE(a.supplier_id, b.supplier_id)
WHERE COALESCE(b.balance, 0) <> COALESCE(a.amt, 0)
ORDER BY COALESCE(a.supplier_id, b.supplier_id) COLLATE "C", COALESCE(a.unit, b.unit::text), COALESCE(a.karat, b.karat) COLLATE "C"`;

type SupplierDriftRow = { supplier_id: string; unit: 'CASH' | 'GOLD'; karat: string; stored: string; computed: string; supplier_name: string };

// Python's JSON grams have no place limit, so a legacy row may carry more than 3: print at max(3, places) rather than throw
const fmt = (x: DecInput): string => {
  const d = new Dec(x);
  return d.toFixed(Math.max(3, d.decimalPlaces()));
};

/** supplier_balances against purchases minus payments, at scale 3, sorted by (supplier, unit, karat). One statement. */
export async function supplierDrifts(q: DbOrTx): Promise<SupplierDrift[]> {
  const { rows } = await q.execute<SupplierDriftRow>(SUPPLIER_DRIFTS_SQL);
  return rows.map((r) => ({
    supplier_id: r.supplier_id,
    unit: r.unit,
    karat: r.karat === '' ? null : r.karat,
    stored: fmt(r.stored),
    computed: fmt(r.computed),
    drift: fmt(new Dec(r.stored).minus(r.computed)),
    supplier_name: r.supplier_name,
  }));
}

const firstTen = <T>(d: T[], line: (x: T) => string): string => d.slice(0, 10).map((x) => `\n  • ${line(x)}`).join('');

export const supplierDriftAlert = (d: SupplierDrift[]): string =>
  `⚠️ Supplier-balance drift detected (${d.length} row(s)).` +
  firstTen(d, (x) => `${x.supplier_name} (${x.unit}${x.karat ? ` ${x.karat}` : ''}): stored=${x.stored}, expected=${x.computed}, drift=${x.drift}`);

export const unitDriftAlert = (d: UnitDrift[]): string =>
  `⚠️ Coin/ounce stock drift detected (${d.length} row(s)).` +
  firstTen(d, (x) => `${x.kind} ${x.code} (${x.name_en}): stored=${x.stored}, expected=${x.computed}, drift=${x.drift > 0 ? '+' : ''}${x.drift}`);
