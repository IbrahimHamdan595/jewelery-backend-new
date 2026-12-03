import { describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import {
  ageMicros,
  createRateCache,
  currentRate,
  deriveStoredKarats,
  goldRateOut,
  historyPoint,
  karatRate,
  NO_RATE_DETAIL,
  rateFlags,
  readRateRow,
  type RateRow,
} from '../../../src/core/gold-rate.js';
import { KARAT_PURITY } from '../../../src/core/karat.js';
import { Dec } from '../../../src/core/money.js';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const agoMin = (m: number): string => new Date(NOW - m * 60_000).toISOString();

describe('karatRate', () => {
  it('stored wins; derived is half-up', () => {
    expect(karatRate('85.18', 'K18', null)).toBe('63.89');
    expect(karatRate('85.18', 'K22', null)).toBe('78.11');
    expect(karatRate('90', 'K21', null)).toBe('78.75');
    expect(karatRate('85.18', 'K18', '63.88')).toBe('63.88');
  });
});

describe('deriveStoredKarats', () => {
  it('uses the raw value, half-even for the karats', () => {
    expect(deriveStoredKarats(new Dec('85.18'))).toEqual({ rate24k: '85.18', rate22k: '78.11', rate21k: '74.53', rate18k: '63.88' });
    expect(deriveStoredKarats(new Dec('84.3149'))).toEqual({ rate24k: '84.31', rate22k: '77.32', rate21k: '73.78', rate18k: '63.24' });
    expect(deriveStoredKarats(new Dec('84.325')).rate24k).toBe('84.33');
  });
});

describe('rateFlags boundaries', () => {
  const at = (m: number, s: number, r: number, n: number, offsetMs = 0) => {
    const f = new Date(NOW - (m * 60 + s) * 1000).toISOString();
    return rateFlags(f, { refreshMinutes: r, alertFailureThreshold: n }, NOW + offsetMs);
  };
  it('R 15, N 3', () => {
    expect(at(15, 0, 15, 3)).toEqual({ isStale: false, marketClosed: false });
    expect(at(15, 1, 15, 3)).toEqual({ isStale: true, marketClosed: false });
    expect(at(45, 0, 15, 3)).toEqual({ isStale: true, marketClosed: false });
    expect(at(45, 1, 15, 3)).toEqual({ isStale: true, marketClosed: true });
  });
  it('R 10, N 2 (shop-tuned)', () => {
    expect(at(9, 0, 10, 2).isStale).toBe(false);
    expect(at(11, 0, 10, 2)).toEqual({ isStale: true, marketClosed: false });
    expect(at(21, 0, 10, 2).marketClosed).toBe(true);
  });
  it('R 10, N 1: the doubled interval still sets the floor, so closed only after 20 minutes', () => {
    expect(at(15, 0, 10, 1)).toEqual({ isStale: true, marketClosed: false });
    expect(at(21, 0, 10, 1).marketClosed).toBe(true);
  });
  it('R 10, N 5: closed only after 50 minutes', () => {
    expect(at(50, 0, 10, 5).marketClosed).toBe(false);
    expect(at(50, 1, 10, 5).marketClosed).toBe(true);
  });
  it('a fetch in the future is fresh', () => {
    expect(rateFlags(agoMin(-5), { refreshMinutes: 15, alertFailureThreshold: 3 }, NOW)).toEqual({ isStale: false, marketClosed: false });
  });
  it('ageMicros is the app-clock age in microseconds, negative for the future', () => {
    expect(ageMicros('2026-12-01T09:59:59.5Z', NOW)).toBe(500_000);
    expect(ageMicros('2026-12-01 10:00:01+00', NOW)).toBe(-1_000_000);
  });
});

describe('currentRate', () => {
  const cfg = { refreshMinutes: 15, alertFailureThreshold: 3 };
  it('null → 503 with the no-rate text', () => {
    try {
      currentRate(null, cfg, NOW);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect(e).toMatchObject({ status: 503, detail: NO_RATE_DETAIL });
    }
  });
  it('an override from 3 days ago is never stale or closed, and derives its karats', () => {
    const row: RateRow = { source: 'override', rate24k: '85.18', rate22k: null, rate21k: null, rate18k: null, fetchedAt: agoMin(3 * 24 * 60) };
    expect(currentRate(row, cfg, NOW)).toEqual({
      source: 'override', rate24k: '85.18', rate22k: '78.11', rate21k: '74.53', rate18k: '63.89',
      fetchedAt: row.fetchedAt, isStale: false, marketClosed: false,
    });
  });
  it('a live row carries its flags and stored karats', () => {
    const row: RateRow = { source: 'live', rate24k: '85.18', rate22k: '78.11', rate21k: '74.53', rate18k: '63.88', fetchedAt: agoMin(20) };
    expect(currentRate(row, cfg, NOW)).toMatchObject({ source: 'live', rate18k: '63.88', isStale: true, marketClosed: false });
  });
});

describe('goldRateOut', () => {
  it('has the contract keys in order, keeps trailing zeros, formats fetched_at', () => {
    const out = goldRateOut({
      source: 'live', rate24k: '80.10', rate22k: '73.4', rate21k: '70', rate18k: '60.075',
      fetchedAt: '2026-12-01 10:00:00.5+00', isStale: false, marketClosed: true,
    });
    expect(Object.keys(out)).toEqual(['rate_24k', 'rate_22k', 'rate_21k', 'rate_18k', 'source', 'fetched_at', 'is_stale', 'market_closed']);
    expect(out).toMatchObject({ rate_24k: '80.10', rate_22k: '73.40', rate_21k: '70.00', rate_18k: '60.08', fetched_at: '2026-12-01T10:00:00.500000Z', market_closed: true });
  });
});

describe('historyPoint', () => {
  it("derives a legacy row's karats and passes per_karat_backfilled through", () => {
    const p = historyPoint({ rate24k: '85.18', rate22k: null, rate21k: null, rate18k: null, perKaratBackfilled: true, fetchedAt: '2026-12-01 12:00:00+02' });
    expect(p).toEqual({
      rate_24k: '85.18', rate_22k: '78.11', rate_21k: '74.53', rate_18k: '63.89',
      per_karat_backfilled: true, fetched_at: '2026-12-01T10:00:00Z',
    });
    expect(Object.keys(p)).toEqual(['rate_24k', 'rate_22k', 'rate_21k', 'rate_18k', 'per_karat_backfilled', 'fetched_at']);
    expect(historyPoint({ rate24k: '85.18', rate22k: '1.00', rate21k: '2.00', rate18k: '3.00', perKaratBackfilled: false, fetchedAt: '2026-12-01 12:00:00+02' })).toMatchObject({ rate_22k: '1.00', rate_18k: '3.00', per_karat_backfilled: false });
  });
});

describe('createRateCache', () => {
  const row: RateRow = { source: 'live', rate24k: '1.00', rate22k: null, rate21k: null, rate18k: null, fetchedAt: agoMin(0) };
  const setup = (ttl?: number) => {
    let reads = 0;
    let now = 0;
    let fail = false;
    const cache = createRateCache(
      async () => {
        reads++;
        if (fail) throw new Error('db down');
        return row;
      },
      ttl,
      () => now,
    );
    return { cache, reads: () => reads, tick: (ms: number) => (now += ms), failNext: (f: boolean) => (fail = f) };
  };
  it('two gets inside the TTL read once; at the TTL, again', async () => {
    const t = setup();
    await t.cache.get();
    t.tick(999);
    await t.cache.get();
    expect(t.reads()).toBe(1);
    t.tick(1);
    await t.cache.get();
    expect(t.reads()).toBe(2);
  });
  it('concurrent gets share one read', async () => {
    const t = setup();
    expect(await Promise.all([t.cache.get(), t.cache.get(), t.cache.get()])).toEqual([row, row, row]);
    expect(t.reads()).toBe(1);
  });
  it('invalidate makes the next get read', async () => {
    const t = setup();
    await t.cache.get();
    t.cache.invalidate();
    await t.cache.get();
    expect(t.reads()).toBe(2);
  });
  it('a rejected read is not cached', async () => {
    const t = setup();
    t.failNext(true);
    await expect(t.cache.get()).rejects.toThrow('db down');
    t.failNext(false);
    expect(await t.cache.get()).toBe(row);
    expect(t.reads()).toBe(2);
  });
  it('a stale rejection does not evict a newer entry', async () => {
    const now = 0;
    let rejectFirst: (e: Error) => void = () => {};
    let call = 0;
    const cache = createRateCache(
      () => (++call === 1 ? new Promise<RateRow | null>((_, rej) => (rejectFirst = rej)) : Promise.resolve(row)),
      1000,
      () => now,
    );
    const first = cache.get();
    cache.invalidate();
    await cache.get(); // second read, now cached
    rejectFirst(new Error('late'));
    await expect(first).rejects.toThrow('late');
    await cache.get();
    expect(call).toBe(2);
  });
});

describe('KARAT_PURITY', () => {
  it('is the shop fineness: K24 is 0.999', () => {
    expect(KARAT_PURITY).toEqual({ K18: '0.750', K21: '0.875', K22: '0.917', K24: '0.999' });
  });
});

describe('readRateRow', () => {
  const row = (source: string, rate: string) => ({ source, rate_24k: rate, rate_22k: null, rate_21k: null, rate_18k: null, fetched_at: '2026-12-01 10:00:00+00' });
  const db = (rows: unknown[]) => ({ execute: async () => ({ rows }) }) as never;
  it('the override wins whichever row the database returns first', async () => {
    expect((await readRateRow(db([row('live', '80.00'), row('override', '85.18')])))?.rate24k).toBe('85.18');
    expect((await readRateRow(db([row('live', '80.00'), row('override', '85.18')])))?.source).toBe('override');
  });
  it('without an override the live row is read; without rows, null', async () => {
    expect((await readRateRow(db([row('live', '80.00')])))?.source).toBe('live');
    expect(await readRateRow(db([]))).toBeNull();
  });
});
