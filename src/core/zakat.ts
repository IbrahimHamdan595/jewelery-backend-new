import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import type { zakatSnapshots } from '../db/schema.js';
import { canonicalJson, type CanonicalValue } from './canonical.js';
import { pydanticJson } from './datetime-out.js';
import type { CurrentRate } from './gold-rate.js';
import { KARAT_PURITY, KARATS, type Karat } from './karat.js';
import { HttpError } from './http-errors.js';
import { Dec, roundHalfUp, toScale } from './money.js';
import { ownedStock } from './pending-stock.js';

// Zakat stays gross, as Python's switchpoint (app/core/zakat.py) says: supplier gold debts are not subtracted.

const ZAKAT_RATE = '0.025';
const ZAKAT_SOURCES = ['products', 'coins', 'ounces', 'lots', 'used'] as const;
type ZakatSource = (typeof ZAKAT_SOURCES)[number];

/** Python's RuntimeError text, not Phase 4's NO_RATE_DETAIL (the zakat screen looks for "rate" in either). */
export const ZAKAT_NO_RATE_DETAIL = 'No gold rate available — run the poller or seed a rate';

export type HoldingRow = { source: ZakatSource; karat: Karat; grams: string };

// R22(a), a planned difference from Python: a pending used piece (bought, not yet polished or melted) counts as `used`.
// [SCALE] 5: one statement, so one consistent state (Python runs four reads). Python's "still on hand" filters exactly;
// a RESERVED product and an inactive coin or bar type still count. So does a piece a PENDING order holds: it is not sold until it is paid.
const HOLDINGS_SQL = sql`
SELECT 'products' AS source, karat, sum(weight_grams * owned_qty) AS grams FROM ${ownedStock('products')} p WHERE owned_qty > 0 GROUP BY karat
UNION ALL SELECT 'coins', karat, sum(weight_grams * owned_qty) FROM ${ownedStock('coin_types')} t WHERE owned_qty > 0 GROUP BY karat
UNION ALL SELECT 'ounces', karat, sum(weight_grams * owned_qty) FROM ${ownedStock('ounce_types')} t WHERE owned_qty > 0 GROUP BY karat
UNION ALL SELECT 'lots', karat, sum(weight_remaining_grams) FROM gold_lots WHERE NOT is_depleted GROUP BY karat
UNION ALL SELECT 'used', karat, sum(weight_grams) FROM walkin_buybacks
 WHERE kind = 'USED_PRODUCT' AND product_id IS NULL AND result_lot_id IS NULL AND weight_grams IS NOT NULL AND karat IS NOT NULL GROUP BY karat`;

/** The grams owned per source and karat (exact numeric sums); a source with nothing has no row. */
export async function holdingRows(q: DbOrTx): Promise<HoldingRow[]> {
  const { rows } = await q.execute<HoldingRow>(HOLDINGS_SQL);
  return rows;
}

type KaratBucket = { karat: Karat; grams_by_source: Record<ZakatSource, string>; total_weight_grams: string; au_grams: string };
export type ZakatHoldings = { by_karat: KaratBucket[]; total_au_grams: string };

const grams = (x: Dec): string => roundHalfUp(x, 3).toFixed(3);

/**
 * Python's _compute_holdings_from_rows: every karat in KARATS order, every source. Each printed figure is rounded
 * half-up from unrounded sums: the total weight from the unrounded sources, the au from the unrounded total, and the
 * grand total from the unrounded au.
 */
export function zakatHoldings(rows: HoldingRow[]): ZakatHoldings {
  const sums = new Map(KARATS.map((k) => [k, new Map(ZAKAT_SOURCES.map((s) => [s, new Dec(0)]))]));
  for (const r of rows) {
    const bucket = sums.get(r.karat)!; // a karat outside KARATS fails loudly, as Python's KeyError
    bucket.set(r.source, bucket.get(r.source)!.plus(r.grams));
  }
  let totalAu = new Dec(0);
  const by_karat = KARATS.map((karat): KaratBucket => {
    const bySource = sums.get(karat)!;
    const total = [...bySource.values()].reduce((a, b) => a.plus(b), new Dec(0));
    const au = total.times(KARAT_PURITY[karat]);
    totalAu = totalAu.plus(au);
    return {
      karat,
      grams_by_source: Object.fromEntries(ZAKAT_SOURCES.map((s) => [s, grams(bySource.get(s)!)])) as Record<ZakatSource, string>,
      total_weight_grams: grams(total),
      au_grams: grams(au),
    };
  });
  return { by_karat, total_au_grams: grams(totalAu) };
}

/** ZakatSummaryOut, in Python's key order. Every figure is at its column's scale (rate 2, nisab and grams 3, USD 2). */
export type ZakatSummary = {
  holdings: ZakatHoldings;
  gold_rate_24k: string;
  gold_rate_source: CurrentRate['source'];
  gold_rate_is_stale: boolean;
  gold_rate_fetched_at: string;
  nisab_grams: string;
  meets_nisab: boolean;
  total_au_value_usd: string;
  zakat_au_grams: string;
  zakat_value_usd: string;
};

/** Python's compute_zakat_summary after its reads: the value and zakat come from the rounded total, half-up. */
export function zakatSummary(h: ZakatHoldings, rate: CurrentRate, nisabGrams: string): ZakatSummary {
  const totalAu = new Dec(h.total_au_grams);
  const zakatAu = roundHalfUp(totalAu.times(ZAKAT_RATE), 3);
  return {
    holdings: h,
    gold_rate_24k: toScale(rate.rate24k, 2), // I7: "2650.40", as the column stores it (Python printed its float, "2650.4")
    gold_rate_source: rate.source,
    gold_rate_is_stale: rate.isStale,
    gold_rate_fetched_at: pydanticJson(rate.fetchedAt),
    nisab_grams: toScale(nisabGrams, 3),
    meets_nisab: totalAu.gte(nisabGrams),
    total_au_value_usd: roundHalfUp(totalAu.times(rate.rate24k), 2).toFixed(2),
    zakat_au_grams: zakatAu.toFixed(3),
    zakat_value_usd: roundHalfUp(zakatAu.times(rate.rate24k), 2).toFixed(2),
  };
}

type BreakdownEntry = Record<ZakatSource | 'total_weight_grams' | 'au_grams', string>;

/** The stored breakdown_by_karat: `{K18: {products, coins, ounces, lots, used, total_weight_grams, au_grams}, …}` (the json column keeps this order). */
export const breakdownJson = (h: ZakatHoldings): Record<Karat, BreakdownEntry> =>
  Object.fromEntries(
    h.by_karat.map((b) => [b.karat, { ...b.grams_by_source, total_weight_grams: b.total_weight_grams, au_grams: b.au_grams }]),
  ) as Record<Karat, BreakdownEntry>;

type SnapshotRow = typeof zakatSnapshots.$inferSelect;

/** The ten fingerprinted columns, named as a row read back names them. */
export type SnapshotValues = Pick<
  SnapshotRow,
  | 'assessmentDate'
  | 'goldRate24KUsdPerGram'
  | 'goldRateSource'
  | 'nisabGramsUsed'
  | 'totalAuGrams'
  | 'totalAuValueUsd'
  | 'zakatAuGrams'
  | 'zakatValueUsd'
  | 'meetsNisab'
  | 'breakdownByKarat'
>;

/** The one values object a snapshot inserts and fingerprints: the summary's column-scale figures as they are. */
export const snapshotValues = (assessmentDate: string, s: ZakatSummary): SnapshotValues => ({
  assessmentDate,
  goldRate24KUsdPerGram: s.gold_rate_24k,
  goldRateSource: s.gold_rate_source,
  nisabGramsUsed: s.nisab_grams,
  totalAuGrams: s.holdings.total_au_grams,
  totalAuValueUsd: s.total_au_value_usd,
  zakatAuGrams: s.zakat_au_grams,
  zakatValueUsd: s.zakat_value_usd,
  meetsNisab: s.meets_nisab,
  breakdownByKarat: breakdownJson(s.holdings),
});

/** Python's ten integrity fields, with the values as stored: decimals at column scale, the date as YYYY-MM-DD, the breakdown as its JSON. */
export const zakatHashFields = (v: SnapshotValues): Record<string, CanonicalValue> => ({
  assessment_date: v.assessmentDate,
  gold_rate_24k_usd_per_gram: v.goldRate24KUsdPerGram,
  gold_rate_source: v.goldRateSource,
  nisab_grams_used: v.nisabGramsUsed,
  total_au_grams: v.totalAuGrams,
  total_au_value_usd: v.totalAuValueUsd,
  zakat_au_grams: v.zakatAuGrams,
  zakat_value_usd: v.zakatValueUsd,
  meets_nisab: v.meetsNisab,
  breakdown_by_karat: v.breakdownByKarat as CanonicalValue, // whatever the json column holds; canonicalJson refuses what it cannot print
});

/** Design §7's canonical text, hashed; no `__prev`, as snapshots do not chain (I7: write and read hash the same text). */
export const zakatHash = (v: SnapshotValues): string => createHash('sha256').update(canonicalJson(zakatHashFields(v))).digest('hex');

// R3: a tampered breakdown (a float, a 10 000-deep nest) makes canonicalJson refuse; that row reads false, never a 500
function hashMatches(row: SnapshotRow): boolean {
  try {
    return zakatHash(row) === row.integrityHash;
  } catch (e) {
    // only the canonical format's own refusals mean tampered data; any other error is a bug and must surface
    if (e instanceof TypeError || e instanceof RangeError) return false;
    throw e;
  }
}

/** ZakatSnapshotOut, in Python's key order; integrity_ok re-hashes the row as read. */
export const snapshotOut = (r: SnapshotRow) => ({
  id: r.id,
  taken_at: pydanticJson(r.takenAt),
  assessment_date: r.assessmentDate,
  taken_by_user_id: r.takenByUserId,
  notes: r.notes,
  gold_rate_24k_usd_per_gram: r.goldRate24KUsdPerGram,
  gold_rate_source: r.goldRateSource,
  nisab_grams_used: r.nisabGramsUsed,
  total_au_grams: r.totalAuGrams,
  total_au_value_usd: r.totalAuValueUsd,
  zakat_au_grams: r.zakatAuGrams,
  zakat_value_usd: r.zakatValueUsd,
  meets_nisab: r.meetsNisab,
  breakdown_by_karat: r.breakdownByKarat,
  integrity_hash: r.integrityHash,
  integrity_ok: hashMatches(r),
});

export type ZakatSnapshotOut = ReturnType<typeof snapshotOut>;

// numeric(14,3) and numeric(14,2): the largest value each column holds
const FITS: readonly (readonly [keyof Pick<SnapshotValues, 'totalAuGrams' | 'totalAuValueUsd' | 'zakatAuGrams' | 'zakatValueUsd'>, string, string])[] = [
  ['totalAuGrams', 'total_au_grams', '99999999999.999'],
  ['totalAuValueUsd', 'total_au_value_usd', '999999999999.99'],
  ['zakatAuGrams', 'zakat_au_grams', '99999999999.999'],
  ['zakatValueUsd', 'zakat_value_usd', '999999999999.99'],
];

/** Carry 11: a figure past its column is a 422 in column order, not the database's 22003 (a 500). */
export function assertSnapshotFits(v: Pick<SnapshotValues, 'totalAuGrams' | 'totalAuValueUsd' | 'zakatAuGrams' | 'zakatValueUsd'>): void {
  for (const [key, field, max] of FITS) {
    if (new Dec(v[key]).gt(max)) throw new HttpError(422, `Zakat snapshot is too large: ${field} ${v[key]} is above ${max}.`);
  }
}
