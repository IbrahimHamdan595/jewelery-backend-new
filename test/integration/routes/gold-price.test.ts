import { Writable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { NO_RATE_DETAIL } from '../../../src/core/gold-rate.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { goldRateHistory, goldRateOverrides, users } from '../../../src/db/schema.js';
import { FEEDS_DOWN_DETAIL, GOLD_OVERRIDE_LOCK_KEY } from '../../../src/routes/gold-price/routes.js';
import { startFeedStub, type FeedStub } from '../../../tools/ref/feed-stub.js';
import { ADMIN, adminCookie, cashierCookie, harness, ledgerRows, seedRate, testConfig, type Harness } from '../../helpers/app.js';

let h: Harness;
let stub: FeedStub;
let admin: string;
let cashier: string;
let adminId: string;

beforeAll(async () => {
  stub = await startFeedStub();
  h = await harness({ GOLD_API_URL: stub.goldapiUrl, GOLDPRICE_URL: stub.goldpriceUrl, GOLD_API_KEY: 'k' });
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  adminId = (await h.db.select().from(users).where(eq(users.email, ADMIN.email)))[0]!.id;
});
afterAll(async () => {
  await h.close();
  await stub.close();
});

// every test starts with no rates and no overrides (the ledger only grows; tests count the rows they add)
beforeEach(async () => {
  stub.mode('up');
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  h.app.goldRates.invalidate();
});

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, cookie?: string, payload?: unknown) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload: payload as object });
const card = (cookie = admin) => call('GET', '/api/gold-price', cookie);
const history = (qs = '', cookie = admin) => call('GET', `/api/gold-price/history${qs}`, cookie);
const setOverride = (payload: unknown, cookie = admin) => call('POST', '/api/gold-price/override', cookie, payload);
const clearOverride = (cookie = admin) => call('DELETE', '/api/gold-price/override', cookie);
const refresh = (cookie = admin) => call('POST', '/api/gold-price/refresh', cookie);
const overrides = () => h.db.select().from(goldRateOverrides).orderBy(goldRateOverrides.setAt);
const histRows = () => h.db.select().from(goldRateHistory);
const ledgerCount = async () =>
  (await Promise.all(['REFRESH_TRIGGERED', 'OVERRIDE_SET', 'OVERRIDE_CLEARED'].map((e) => ledgerRows(h.db, `GOLD_RATE_${e}`)))).flat().length;
/** The rows of one event type added after the first `before`. */
const added = async (type: string, before: number) => (await ledgerRows(h.db, type)).slice(before);
const count = async (type: string) => (await ledgerRows(h.db, type)).length;
const points = (res: LightMyRequestResponse) => (res.json() as { rate_24k: string }[]).map((p) => p.rate_24k);

describe('access (A6)', () => {
  it("GET /gold-price and /history without a session → 401 'Not authenticated'; as a cashier → 200", async () => {
    await seedRate(h.db, { rate24k: '85.18', ageMinutes: 1 });
    for (const url of ['/api/gold-price', '/api/gold-price/history']) {
      const res = await call('GET', url);
      expect([res.statusCode, res.json()]).toEqual([401, { detail: 'Not authenticated' }]);
      expect((await call('GET', url, cashier)).statusCode).toBe(200);
    }
  });

  it.each([
    ['POST', '/api/gold-price/refresh', undefined],
    ['POST', '/api/gold-price/override', { rate_24k: '85', reason: 'feed check' }],
    ['DELETE', '/api/gold-price/override', undefined],
  ] as const)('%s %s: no session → 401; cashier → 403 Admin access required; nothing written', async (method, url, payload) => {
    const ledger = await ledgerCount();
    const none = await call(method, url, undefined, payload);
    expect([none.statusCode, none.json()]).toEqual([401, { detail: 'Not authenticated' }]);
    const res = await call(method, url, cashier, payload);
    expect([res.statusCode, res.json()]).toEqual([403, { detail: 'Admin access required' }]);
    expect(await histRows()).toHaveLength(0);
    expect(await overrides()).toHaveLength(0);
    expect(await ledgerCount()).toBe(ledger);
    expect(stub.hits.goldapi).toBe(0);
  });

  it.each(['/api/gold-price/', '/api/gold-price/history/'])('GET %s → 404 (FastAPI answers 307)', async (url) => {
    expect((await call('GET', url, admin)).statusCode).toBe(404);
  });
});

describe('current rate', () => {
  it('no rate yet → 503 with NO_RATE_DETAIL', async () => {
    const res = await card();
    expect([res.statusCode, res.json()]).toEqual([503, { detail: NO_RATE_DETAIL }]);
  });

  it.each([
    [10, false, false],
    [20, true, false],
    [50, true, true],
  ])('a live row: stored karats, source live, %i minutes old → stale %s, closed %s', async (age, stale, closed) => {
    await seedRate(h.db, { rate24k: '85.18', ageMinutes: age });
    h.app.goldRates.invalidate();
    const res = await card();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      rate_24k: '85.18', rate_22k: '78.11', rate_21k: '74.53', rate_18k: '63.88', source: 'live', is_stale: stale, market_closed: closed,
    });
  });

  it("trailing zero kept: 80.10 → '80.10'", async () => {
    await seedRate(h.db, { rate24k: '80.10', ageMinutes: 1 });
    expect((await card()).json().rate_24k).toBe('80.10');
  });

  it('an override: derived half-up (85.18 → rate_18k 63.89), fetched_at is set_at, never stale', async () => {
    await seedRate(h.db, { rate24k: '80', ageMinutes: 600 });
    expect((await setOverride({ rate_24k: '85.18', reason: 'feed check' })).statusCode).toBe(200);
    const [row] = await overrides();
    const res = await card();
    expect(res.json()).toMatchObject({ rate_24k: '85.18', rate_22k: '78.11', rate_21k: '74.53', rate_18k: '63.89', source: 'override', is_stale: false, market_closed: false });
    expect(new Date(res.json().fetched_at).getTime()).toBe(new Date(row!.setAt).getTime());
  });

  it('the card and the latest history point show the same karats', async () => {
    await seedRate(h.db, { rate24k: '85.18', ageMinutes: 5 });
    const c = (await card()).json();
    const last = (await history()).json().at(-1);
    expect({ a: c.rate_24k, b: c.rate_22k, c: c.rate_21k, d: c.rate_18k }).toEqual({ a: last.rate_24k, b: last.rate_22k, c: last.rate_21k, d: last.rate_18k });
  });
});

describe('history', () => {
  it('default is 24h; 7d; 30d; an unknown range and a granularity without a date mean 24h', async () => {
    await seedRate(h.db, { rate24k: '80.01', ageMinutes: 60 });
    await seedRate(h.db, { rate24k: '80.02', ageMinutes: 3 * 24 * 60 });
    await seedRate(h.db, { rate24k: '80.03', ageMinutes: 10 * 24 * 60 });
    await seedRate(h.db, { rate24k: '80.04', ageMinutes: 40 * 24 * 60 });
    const day = ['80.01'];
    expect(points(await history())).toEqual(day);
    expect(points(await history('?range=24h'))).toEqual(day);
    expect(points(await history('?range=7d'))).toEqual(['80.02', '80.01']);
    expect(points(await history('?range=30d'))).toEqual(['80.03', '80.02', '80.01']);
    expect(points(await history('?range=1y'))).toEqual(day);
    expect(points(await history('?granularity=day'))).toEqual(day);
    expect(points(await history('?date=2025-03-10'))).toEqual(day);
  });

  it.each(['toString', '__proto__', 'constructor', '%00'])('?range=%s → 200, the 24h rows (no prototype lookup, no SQL error)', async (range) => {
    await seedRate(h.db, { rate24k: '80.01', ageMinutes: 60 });
    await seedRate(h.db, { rate24k: '80.02', ageMinutes: 3 * 24 * 60 });
    const res = await history(`?range=${range}`);
    expect(res.statusCode).toBe(200);
    expect(points(res)).toEqual(['80.01']);
  });

  it('a repeated query key → 422 string_type (FastAPI keeps the last value)', async () => {
    const res = await history('?range=7d&range=30d');
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'string_type', loc: ['query', 'range'] });
  });

  it('day and month are raw rows; year is one point per Beirut day', async () => {
    // Beirut is UTC+2 on 10-11 March 2025: the first two rows are the 10th, the third is 02:30 on the 11th
    await seedRate(h.db, { rate24k: '80.01', fetchedAt: '2025-03-10T08:00:00Z' });
    await seedRate(h.db, { rate24k: '80.02', fetchedAt: '2025-03-10T20:00:00Z' });
    await seedRate(h.db, { rate24k: '80.03', fetchedAt: '2025-03-11T00:30:00Z' });
    await seedRate(h.db, { rate24k: '80.04', fetchedAt: '2025-04-02T08:00:00Z' });
    expect(points(await history('?granularity=day&date=2025-03-10'))).toEqual(['80.01', '80.02']);
    expect(points(await history('?granularity=month&date=2025-03-15'))).toEqual(['80.01', '80.02', '80.03']);
    expect(points(await history('?granularity=year&date=2025-06-01'))).toEqual(['80.02', '80.03', '80.04']);
  });

  it("a legacy row's karats are derived and per_karat_backfilled passes through", async () => {
    await seedRate(h.db, { rate24k: '85.18', ageMinutes: 5, karats: null, backfilled: true });
    const [p] = (await history()).json();
    expect(p).toMatchObject({ rate_24k: '85.18', rate_22k: '78.11', rate_21k: '74.53', rate_18k: '63.89', per_karat_backfilled: true });
    expect(Object.keys(p)).toEqual(['rate_24k', 'rate_22k', 'rate_21k', 'rate_18k', 'per_karat_backfilled', 'fetched_at']);
  });

  it.each([
    ['?granularity=day&date=2025-13-45', "Invalid date '2025-13-45'; expected YYYY-MM-DD"],
    ['?granularity=week&date=2025-03-10', "unknown granularity 'week'; expected day|month|year"],
    ['?granularity=year&date=9999-01-01', 'year 10000 is out of range'],
    ['?granularity=day&date=%00', "Invalid date '\u0000'; expected YYYY-MM-DD"],
  ])('422 text for %s', async (qs, detail) => {
    const res = await history(qs);
    expect([res.statusCode, res.json()]).toEqual([422, { detail }]);
  });
});

describe('refresh', () => {
  it("feed up → 200 {rate: '85.18', source: 'goldapi'}, one history row, one ledger row; GET shows it at once", async () => {
    await seedRate(h.db, { rate24k: '80', ageMinutes: 5 });
    expect((await card()).json().rate_24k).toBe('80.00'); // primes the cache
    const before = await count(INVENTORY_EVENT.GOLD_RATE_REFRESH_TRIGGERED);
    const res = await refresh();
    expect([res.statusCode, res.json()]).toEqual([200, { rate: '85.18', source: 'goldapi' }]);
    const fresh = (await histRows()).find((r) => r.rate24K === '85.18')!;
    expect(fresh).toMatchObject({ rate24K: '85.18', rate18K: '63.88' });
    const [row, ...rest] = await added(INVENTORY_EVENT.GOLD_RATE_REFRESH_TRIGGERED, before);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ actorUserId: adminId, refType: 'gold_rate_history', refId: fresh.id, payload: { rate_24k: '85.18', source: 'goldapi' } });
    expect((await card()).json().rate_24k).toBe('85.18');
  });

  it("a half-cent feed value: rate and payload are both the stored '84.33'", async () => {
    stub.set('goldapi', { status: 200, body: { price_gram_24k: 84.325 } });
    const before = await count(INVENTORY_EVENT.GOLD_RATE_REFRESH_TRIGGERED);
    const res = await refresh();
    expect(res.json()).toEqual({ rate: '84.33', source: 'goldapi' });
    expect((await added(INVENTORY_EVENT.GOLD_RATE_REFRESH_TRIGGERED, before))[0]!.payload).toEqual({ rate_24k: '84.33', source: 'goldapi' });
  });

  it('a GoldAPI value 31x the last live rate is refused: the app wires the plausibility reference into the refresh feed', async () => {
    await seedRate(h.db, { rate24k: '85.18', ageMinutes: 5 });
    stub.set('goldapi', { status: 200, body: { price_gram_24k: 2640.58 } });
    const res = await refresh();
    expect([res.statusCode, res.json()]).toEqual([200, { rate: '85.21', source: 'lbma' }]);
    expect(stub.hits.goldapi).toBe(1);
  });

  it('GoldAPI down → source lbma, rate 85.21', async () => {
    stub.set('goldapi', { status: 503 });
    const res = await refresh();
    expect([res.statusCode, res.json()]).toEqual([200, { rate: '85.21', source: 'lbma' }]);
  });

  it('both feeds down → 502 FEEDS_DOWN_DETAIL; no history row, no ledger row (A8)', async () => {
    stub.mode('down');
    const ledger = await ledgerCount();
    const res = await refresh();
    expect([res.statusCode, res.json()]).toEqual([502, { detail: FEEDS_DOWN_DETAIL }]);
    expect(FEEDS_DOWN_DETAIL).toBe('Both gold rate feeds are down (GoldAPI and goldprice.org). Try again in a few minutes.');
    expect(await histRows()).toHaveLength(0);
    expect(await ledgerCount()).toBe(ledger);
  });

  it("FEEDS_DOWN_DETAIL is the plan's A8 text", async () => {
    // a fresh import: under Stryker's vitest runner the file's own import keeps the module as first evaluated, so only a fresh one sees a mutated constant
    vi.resetModules();
    const { FEEDS_DOWN_DETAIL: text } = await import('../../../src/routes/gold-price/routes.js');
    expect(text).toBe('Both gold rate feeds are down (GoldAPI and goldprice.org). Try again in a few minutes.');
  });

  it('a 502 logs the feed causes, never the key', async () => {
    stub.mode('down');
    let out = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const app = await buildApp({
      config: testConfig({ DATABASE_URL: h.url, ENVIRONMENT: 'development', LOG_LEVEL: 'warn', GOLD_API_URL: stub.goldapiUrl, GOLDPRICE_URL: stub.goldpriceUrl, GOLD_API_KEY: 'key-must-not-leak' }),
      logStream,
    });
    try {
      expect((await app.inject({ method: 'POST', url: '/api/gold-price/refresh', headers: { cookie: admin } })).statusCode).toBe(502);
    } finally {
      await app.close();
    }
    expect(out).toContain('gold refresh: both feeds failed');
    expect(out).toContain('goldapi: HTTP 503; goldprice: HTTP 503');
    expect(out).not.toContain('key-must-not-leak');
  });
});

describe('override set (A7)', () => {
  it("85.18 as a JSON number → 200 {message: 'Override set', rate_24k: '85.18'}; one active row, SET payload", async () => {
    const before = await count(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET);
    const res = await setOverride({ rate_24k: 85.18, reason: 'feed check' });
    expect([res.statusCode, res.json()]).toEqual([200, { message: 'Override set', rate_24k: '85.18' }]);
    const rows = await overrides();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rate24K: '85.18', isActive: true, setBy: adminId, clearedAt: null });
    const [row] = await added(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET, before);
    expect(row).toMatchObject({ actorUserId: adminId, refType: 'gold_rate_override', refId: rows[0]!.id });
    expect(row!.payload).toEqual({ rate_24k: '85.18', prior_rate_24k: null, reason: 'feed check' });
  });

  it('a second set deactivates the first (cleared_at set) and records prior_rate_24k', async () => {
    await setOverride({ rate_24k: '85.18', reason: 'first' });
    const before = await count(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET);
    await setOverride({ rate_24k: '90', reason: 'second' });
    const [first, second] = await overrides();
    expect([first!.isActive, first!.clearedAt !== null, second!.isActive, second!.rate24K]).toEqual([false, true, true, '90.00']);
    expect((await added(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET, before))[0]!.payload).toEqual({ rate_24k: '90.00', prior_rate_24k: '85.18', reason: 'second' });
  });

  const rejected = (type: string, msg: string, field: string, input: unknown, ctx?: unknown) =>
    [{ type, loc: ['body', field], msg, input, ...(ctx ? { ctx } : {}) }] as const;
  const okReason = 'feed check';
  const cases: [string, unknown, readonly object[]][] = [
    ["'4500.125'", { rate_24k: '4500.125', reason: okReason }, rejected('decimal_max_places', 'Decimal input should have no more than 2 decimal places', 'rate_24k', '4500.125', { decimal_places: 2 })],
    ["'1000000000'", { rate_24k: '1000000000', reason: okReason }, rejected('decimal_whole_digits', 'Decimal input should have no more than 8 digits before the decimal point', 'rate_24k', '1000000000', { whole_digits: 8 })],
    ['1000000000', { rate_24k: 1000000000, reason: okReason }, rejected('decimal_whole_digits', 'Decimal input should have no more than 8 digits before the decimal point', 'rate_24k', 1000000000, { whole_digits: 8 })],
    ["'0'", { rate_24k: '0', reason: okReason }, rejected('greater_than', 'Input should be greater than 0', 'rate_24k', '0', { gt: 0 })],
    ['-5', { rate_24k: -5, reason: okReason }, rejected('greater_than', 'Input should be greater than 0', 'rate_24k', -5, { gt: 0 })],
    ...['abc', '1e3', '0x10'].map((v): [string, unknown, readonly object[]] => [`'${v}'`, { rate_24k: v, reason: okReason }, rejected('decimal_parsing', 'Input should be a valid decimal', 'rate_24k', v)]),
    ["reason 'ab'", { rate_24k: '85', reason: 'ab' }, rejected('string_too_short', 'String should have at least 3 characters', 'reason', 'ab', { min_length: 3 })],
    ['a whitespace-only reason is refused', { rate_24k: '85', reason: '   ' }, rejected('string_too_short', 'String should have at least 3 characters', 'reason', '   ', { min_length: 3 })],
    ['501 x', { rate_24k: '85', reason: 'x'.repeat(501) }, rejected('string_too_long', 'String should have at most 500 characters', 'reason', 'x'.repeat(501), { max_length: 500 })],
    ['reason 5', { rate_24k: '85', reason: 5 }, rejected('string_type', 'Input should be a valid string', 'reason', 5)],
    ['a NUL in the reason', { rate_24k: '85', reason: 'a\0bc' }, rejected('value_error', 'Value error, text must not contain NUL characters', 'reason', 'a\0bc')],
    [
      '{}',
      {},
      [
        { type: 'missing', loc: ['body', 'rate_24k'], msg: 'Field required', input: null },
        { type: 'missing', loc: ['body', 'reason'], msg: 'Field required', input: null },
      ],
    ],
  ];
  it.each(cases)('422 for %s, nothing written', async (_name, payload, detail) => {
    const ledger = await ledgerCount();
    const res = await setOverride(payload);
    expect([res.statusCode, res.json()]).toEqual([422, { detail }]);
    expect(await overrides()).toHaveLength(0);
    expect(await ledgerCount()).toBe(ledger);
  });

  it('a 500-character Arabic reason is accepted', async () => {
    expect((await setOverride({ rate_24k: '85', reason: 'ذ'.repeat(500) })).statusCode).toBe(200);
  });

  it('surrounding spaces are trimmed before storing', async () => {
    const before = await count(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET);
    expect((await setOverride({ rate_24k: '85', reason: '  feed check \n' })).statusCode).toBe(200);
    expect((await added(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET, before))[0]!.payload).toMatchObject({ reason: 'feed check' });
  });

  it('unknown keys are ignored: the row still belongs to the caller, is active, and has its own id', async () => {
    const res = await setOverride({ rate_24k: '85', reason: 'feed check', is_active: false, set_by: 'x', id: 'y', cleared_at: '2020-01-01' });
    expect(res.statusCode).toBe(200);
    const [row] = await overrides();
    expect(row).toMatchObject({ setBy: adminId, isActive: true, clearedAt: null });
    expect(row!.id).not.toBe('y');
  });

  it('the override shows at once, even after the card was read (the cache is invalidated)', async () => {
    await seedRate(h.db, { rate24k: '80', ageMinutes: 5 });
    expect((await card()).json().source).toBe('live');
    await setOverride({ rate_24k: '85.18', reason: 'feed check' });
    expect((await card()).json()).toMatchObject({ source: 'override', rate_24k: '85.18' });
  });
});

describe('override plausibility (a typo must not price the shop)', () => {
  it('more than 20% from the last live rate → 422 and nothing set, unless confirm: true', async () => {
    await seedRate(h.db, { rate24k: '95.00', ageMinutes: 5 });
    const typo = await setOverride({ rate_24k: '9.50', reason: 'feed check' });
    expect(typo.statusCode).toBe(422);
    expect(typo.json().detail).toContain('95.00');
    expect(await overrides()).toHaveLength(0);
    const confirmed = await setOverride({ rate_24k: '9.50', reason: 'feed check', confirm: true });
    expect(confirmed.statusCode).toBe(200);
    expect(await overrides()).toHaveLength(1);
  });

  it('within 20%, or with no live rate ever, it is set as before', async () => {
    await seedRate(h.db, { rate24k: '95.00', ageMinutes: 5 });
    expect((await setOverride({ rate_24k: '110', reason: 'feed check' })).statusCode).toBe(200);
    await h.db.delete(goldRateHistory);
    expect((await setOverride({ rate_24k: '9.50', reason: 'feed check' })).statusCode).toBe(200);
  });

  it('feeds down for three days: the typo is still checked against the last live rate (re-audit)', async () => {
    await h.db.delete(goldRateHistory);
    await seedRate(h.db, { rate24k: '95.00', ageMinutes: 3 * 24 * 60 });
    expect((await setOverride({ rate_24k: '9.50', reason: 'feeds down' })).statusCode).toBe(422);
  });
});

describe('override clear', () => {
  it('clears the active override: CLEARED row with the override id; GET shows the live rate again', async () => {
    await seedRate(h.db, { rate24k: '80', ageMinutes: 5 });
    await setOverride({ rate_24k: '85.18', reason: 'feed check' });
    expect((await card()).json().source).toBe('override'); // primes the cache
    const before = await count(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_CLEARED);
    const res = await clearOverride();
    expect([res.statusCode, res.json()]).toEqual([200, { message: 'Override cleared' }]);
    const [o] = await overrides();
    expect([o!.isActive, o!.clearedAt !== null]).toEqual([false, true]);
    const [row] = await added(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_CLEARED, before);
    expect(row).toMatchObject({ actorUserId: adminId, refType: 'gold_rate_override', refId: o!.id, payload: { prior_rate_24k: '85.18' } });
    expect((await card()).json()).toMatchObject({ source: 'live', rate_24k: '80.00' });
  });

  it('nothing active → 200, no ledger row', async () => {
    const before = await ledgerCount();
    const res = await clearOverride();
    expect([res.statusCode, res.json()]).toEqual([200, { message: 'Override cleared' }]);
    expect(await ledgerCount()).toBe(before);
  });
});

describe('races and the override lock', () => {
  it('race: two overrides at once (90 and 91)', async () => {
    const before = await count(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET);
    const res = await Promise.all([setOverride({ rate_24k: '90', reason: 'first' }), setOverride({ rate_24k: '91', reason: 'second' })]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    const rows = await overrides();
    const active = rows.filter((r) => r.isActive);
    expect(active).toHaveLength(1);
    const [a, b] = (await added(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET, before)).map((r) => r.payload as Record<string, string>);
    expect(b!.prior_rate_24k).toBe(a!.rate_24k);
    expect(active[0]!.rate24K).toBe(b!.rate_24k);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });

  it('race: two clears with one override active → one CLEARED row', async () => {
    await setOverride({ rate_24k: '90', reason: 'first' });
    const before = await count(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_CLEARED);
    const res = await Promise.all([clearOverride(), clearOverride()]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(await added(INVENTORY_EVENT.GOLD_RATE_OVERRIDE_CLEARED, before)).toHaveLength(1);
  });

  it('race: set and clear at once → the stored state matches the last ledger row', async () => {
    await setOverride({ rate_24k: '90', reason: 'first' });
    await Promise.all([setOverride({ rate_24k: '91', reason: 'second' }), clearOverride()]);
    const active = (await overrides()).filter((r) => r.isActive);
    const events = (await ledgerRows(h.db)).filter((r) => r.eventType.startsWith('GOLD_RATE_OVERRIDE_'));
    const last = events.at(-1)!;
    expect(active).toHaveLength(last.eventType === INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET ? 1 : 0);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });

  /** Holds the override lock in another transaction, fires the request, waits until it queues on that lock, then lets go. */
  async function whileLockHeld(fire: () => Promise<LightMyRequestResponse>) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const holder = h.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${GOLD_OVERRIDE_LOCK_KEY})`);
      locked();
      await gate;
    });
    await holding;
    const pending = fire();
    const waiting = () =>
      h.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
    let n = 0;
    for (let i = 0; i < 500 && n === 0; i++) {
      n = (await waiting()).rows[0]!.n;
      if (n === 0) await new Promise((r) => setTimeout(r, 10));
    }
    const writtenWhileWaiting = (await overrides()).length;
    release();
    await holder;
    return { res: await pending, waiting: n, writtenWhileWaiting };
  }

  it('set waits for GOLD_OVERRIDE_LOCK_KEY, then writes one active row', async () => {
    const { res, waiting, writtenWhileWaiting } = await whileLockHeld(() => setOverride({ rate_24k: '90', reason: 'locked' }));
    expect([res.statusCode, waiting, writtenWhileWaiting]).toEqual([200, 1, 0]);
    expect((await overrides()).filter((r) => r.isActive)).toHaveLength(1);
  });

  it('clear waits for GOLD_OVERRIDE_LOCK_KEY, then clears', async () => {
    await setOverride({ rate_24k: '90', reason: 'first' });
    const { res, waiting } = await whileLockHeld(() => clearOverride());
    expect([res.statusCode, waiting]).toEqual([200, 1]);
    expect((await overrides()).filter((r) => r.isActive)).toHaveLength(0);
  });
});

describe('instances', () => {
  it('an override set on instance A shows on instance B within 1.1 s', async () => {
    const b = await buildApp({ config: testConfig({ DATABASE_URL: h.url }) });
    try {
      await seedRate(h.db, { rate24k: '80', ageMinutes: 5 });
      const onB = () => b.inject({ method: 'GET', url: '/api/gold-price', headers: { cookie: admin } });
      expect((await onB()).json().source).toBe('live'); // B's cache now holds the live row
      await setOverride({ rate_24k: '85.18', reason: 'feed check' });
      await new Promise((r) => setTimeout(r, 1100));
      expect((await onB()).json()).toMatchObject({ source: 'override', rate_24k: '85.18' });
    } finally {
      await b.close();
    }
  });
});

describe('chain', () => {
  it('the inventory chain verifies after everything above', async () => {
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});
