import { sql, type SQL } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { goldRateHistory } from '../db/schema.js';
import { BEIRUT_TZ, type UtcRange } from './daterange.js';
import { epochMicros, pydanticJson } from './datetime-out.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { KARAT_PURITY, type Karat } from './karat.js';
import { Dec, money, roundHalfEven, roundHalfUp } from './money.js';
import type { Config } from '../config.js';

export const NO_RATE_DETAIL = 'No gold rate available yet. Refresh the rate or set an override.';

export type StalenessConfig = Pick<Config['gold'], 'refreshMinutes' | 'alertFailureThreshold'>;

export type RateRow = {
  source: 'override' | 'live';
  rate24k: string;
  rate22k: string | null;
  rate21k: string | null;
  rate18k: string | null;
  fetchedAt: string;
};

export type CurrentRate = {
  source: 'override' | 'live';
  rate24k: string;
  rate22k: string;
  rate21k: string;
  rate18k: string;
  fetchedAt: string;
  isStale: boolean;
  marketClosed: boolean;
};

type RateRowSql = {
  source: RateRow['source'];
  rate_24k: string;
  rate_22k: string | null;
  rate_21k: string | null;
  rate_18k: string | null;
  fetched_at: string;
};

/** The rate in force, in one statement: the active override if there is one, else the newest live row, else null. */
export async function readRateRow(db: DbOrTx): Promise<RateRow | null> {
  const { rows } = await db.execute<RateRowSql>(sql`
    (SELECT 'override' AS source, rate_24k, NULL::numeric AS rate_22k, NULL::numeric AS rate_21k, NULL::numeric AS rate_18k, set_at AS fetched_at
       FROM gold_rate_overrides WHERE is_active LIMIT 1)
    UNION ALL
    (SELECT 'live', rate_24k, rate_22k, rate_21k, rate_18k, fetched_at
       FROM gold_rate_history ORDER BY fetched_at DESC LIMIT 1)`);
  const r = rows.find((x) => x.source === 'override') ?? rows[0];
  return r ? { source: r.source, rate24k: r.rate_24k, rate22k: r.rate_22k, rate21k: r.rate_21k, rate18k: r.rate_18k, fetchedAt: r.fetched_at } : null;
}

/** Microseconds since the fetch on the app clock; negative when the fetch is in the future (a skewed clock). */
export const ageMicros = (fetchedAt: string, nowMs: number): number => nowMs * 1000 - epochMicros(fetchedAt);

const MINUTE_US = 60e6;

export function rateFlags(fetchedAt: string, cfg: StalenessConfig, nowMs: number): { isStale: boolean; marketClosed: boolean } {
  const age = ageMicros(fetchedAt, nowMs);
  const r = cfg.refreshMinutes;
  return { isStale: age > r * MINUTE_US, marketClosed: age > Math.max(2 * r, cfg.alertFailureThreshold * r) * MINUTE_US };
}

/** A stored karat, else 24K × purity (half-up). */
export const karatRate = (rate24k: string, karat: 'K22' | 'K21' | 'K18', stored: string | null): string =>
  stored ?? money(new Dec(rate24k).times(KARAT_PURITY[karat]));

export function currentRate(row: RateRow | null, cfg: StalenessConfig, nowMs = Date.now()): CurrentRate {
  if (!row) throw new HttpError(503, NO_RATE_DETAIL);
  const flags = row.source === 'override' ? { isStale: false, marketClosed: false } : rateFlags(row.fetchedAt, cfg, nowMs);
  return {
    source: row.source,
    rate24k: row.rate24k,
    rate22k: karatRate(row.rate24k, 'K22', row.rate22k),
    rate21k: karatRate(row.rate24k, 'K21', row.rate21k),
    rate18k: karatRate(row.rate24k, 'K18', row.rate18k),
    fetchedAt: row.fetchedAt,
    ...flags,
  };
}

export type GoldRateOut = {
  rate_24k: string;
  rate_22k: string;
  rate_21k: string;
  rate_18k: string;
  source: 'override' | 'live';
  fetched_at: string;
  is_stale: boolean;
  market_closed: boolean;
};

export const goldRateOut = (r: CurrentRate): GoldRateOut => ({
  rate_24k: money(r.rate24k),
  rate_22k: money(r.rate22k),
  rate_21k: money(r.rate21k),
  rate_18k: money(r.rate18k),
  source: r.source,
  fetched_at: pydanticJson(r.fetchedAt),
  is_stale: r.isStale,
  market_closed: r.marketClosed,
});

/** What a polled row stores: 24K half-up (as NUMERIC(10,2) rounds), each other karat half-even from the raw value (Python's quantize). */
export function deriveStoredKarats(raw24k: Dec): { rate24k: string; rate22k: string; rate21k: string; rate18k: string } {
  const karat = (k: Karat): string => roundHalfEven(raw24k.times(KARAT_PURITY[k]), 2).toFixed(2);
  return { rate24k: roundHalfUp(raw24k, 2).toFixed(2), rate22k: karat('K22'), rate21k: karat('K21'), rate18k: karat('K18') };
}

/** fetched_at is the database's now(), the clock that also stamps and ages rows. */
export async function insertRate(db: DbOrTx, raw24k: Dec, source: string): Promise<{ id: string; rate24k: string }> {
  const k = deriveStoredKarats(raw24k);
  const [row] = await db
    .insert(goldRateHistory)
    .values({ id: newId(), rate24K: k.rate24k, rate22K: k.rate22k, rate21K: k.rate21k, rate18K: k.rate18k, perKaratBackfilled: false, source })
    .returning({ id: goldRateHistory.id, rate24k: goldRateHistory.rate24K });
  if (!row) throw new Error('gold rate not inserted');
  return row;
}

export type HistoryRow = {
  rate24k: string;
  rate22k: string | null;
  rate21k: string | null;
  rate18k: string | null;
  perKaratBackfilled: boolean;
  fetchedAt: string;
};

export type GoldRateHistoryPoint = {
  rate_24k: string;
  rate_22k: string;
  rate_21k: string;
  rate_18k: string;
  per_karat_backfilled: boolean;
  fetched_at: string;
};

export const historyPoint = (r: HistoryRow): GoldRateHistoryPoint => ({
  rate_24k: r.rate24k,
  rate_22k: karatRate(r.rate24k, 'K22', r.rate22k),
  rate_21k: karatRate(r.rate24k, 'K21', r.rate21k),
  rate_18k: karatRate(r.rate24k, 'K18', r.rate18k),
  per_karat_backfilled: r.perKaratBackfilled,
  fetched_at: pydanticJson(r.fetchedAt),
});

type HistoryRowSql = { rate_24k: string; rate_22k: string | null; rate_21k: string | null; rate_18k: string | null; per_karat_backfilled: boolean; fetched_at: string };

const POINT_COLUMNS = sql`rate_24k, rate_22k, rate_21k, rate_18k, per_karat_backfilled, fetched_at`;

async function history(db: DbOrTx, query: SQL): Promise<HistoryRow[]> {
  const { rows } = await db.execute<HistoryRowSql>(query);
  return rows.map((r) => ({
    rate24k: r.rate_24k,
    rate22k: r.rate_22k,
    rate21k: r.rate_21k,
    rate18k: r.rate_18k,
    perKaratBackfilled: r.per_karat_backfilled,
    fetchedAt: r.fetched_at,
  }));
}

export const historySince = (db: DbOrTx, hours: number): Promise<HistoryRow[]> =>
  history(db, sql`SELECT ${POINT_COLUMNS} FROM gold_rate_history WHERE fetched_at >= now() - make_interval(hours => ${hours}) ORDER BY fetched_at`);

export const historyBetween = (db: DbOrTx, r: UtcRange): Promise<HistoryRow[]> =>
  history(db, sql`SELECT ${POINT_COLUMNS} FROM gold_rate_history WHERE fetched_at >= ${r.start} AND fetched_at < ${r.end} ORDER BY fetched_at`);

/** The last row of each Beirut calendar day. The zone is bound once, through `day`: two parameters make DISTINCT ON fail with 42P10. */
export const historyDailyCloses = (db: DbOrTx, r: UtcRange): Promise<HistoryRow[]> =>
  history(
    db,
    sql`SELECT * FROM (
      SELECT DISTINCT ON (day) ${POINT_COLUMNS}
      FROM (
        SELECT ${POINT_COLUMNS}, (fetched_at AT TIME ZONE ${BEIRUT_TZ})::date AS day
        FROM gold_rate_history
        WHERE fetched_at >= ${r.start} AND fetched_at < ${r.end}
      ) h
      ORDER BY day, fetched_at DESC
    ) closes ORDER BY fetched_at`,
  );

/** The newest live (goldapi or lbma) rate from the last 24 h on the database clock, or null: the plausibility reference. One probe on ix_gold_history_fetched_at. */
/** `anyAge`: the newest live rate however old (the override check: feeds down for days is when an owner types a rate). */
export async function lastLiveRate(db: DbOrTx, { anyAge = false } = {}): Promise<Dec | null> {
  const { rows } = await db.execute<{ rate_24k: string }>(sql`
    SELECT rate_24k FROM gold_rate_history
    WHERE source IN ('goldapi', 'lbma') ${anyAge ? sql`` : sql`AND fetched_at >= now() - interval '24 hours'`}
    ORDER BY fetched_at DESC LIMIT 1`);
  return rows[0] ? new Dec(rows[0].rate_24k) : null;
}

export type RateCache = { get(): Promise<RateRow | null>; invalidate(): void };

/** Single-flight, 1 s by default: concurrent callers share one read, and a failed read is never kept. */
export function createRateCache(read: () => Promise<RateRow | null>, ttlMs = 1000, clock = Date.now): RateCache {
  let entry: { until: number; value: Promise<RateRow | null> } | null = null;
  return {
    get() {
      const now = clock();
      if (entry && now < entry.until) return entry.value;
      const mine = { until: now + ttlMs, value: read() };
      entry = mine;
      mine.value.catch(() => {
        if (entry === mine) entry = null;
      });
      return mine.value;
    },
    invalidate() {
      entry = null;
    },
  };
}
