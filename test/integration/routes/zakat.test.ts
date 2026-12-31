import { Writable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { newId } from '../../../src/core/ids.js';
import { zakatHash, type SnapshotValues } from '../../../src/core/zakat.js';
import { goldRateHistory, goldRateOverrides, settings, users, zakatSnapshots } from '../../../src/db/schema.js';
import { adminCookie, cashierCookie, harness, ledgerRows, race, roleCookie, seedRate, testConfig, type Harness } from '../../helpers/app.js';
import { addLot, addProduct, addUnitType } from '../../helpers/catalog.js';
import { postOrder } from '../../helpers/orders.js';
import { addBuyback } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
let adminId: string;

const SET_AT = '2026-11-30 10:00:00.123+00';

const setOverride = async (rate24K: string) => {
  await h.db.delete(goldRateOverrides);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K, setBy: 'admin', isActive: true, setAt: SET_AT });
};
const clearRates = async () => {
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
};
/** Runs `stmt` with the append-only triggers off (a tamper, or a cleanup). */
const maintenance = (stmt: ReturnType<typeof sql>) =>
  h.db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
    await tx.execute(stmt);
  });

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  adminId = (await h.db.select({ id: users.id }).from(users).where(eq(users.role, 'ADMIN')))[0]!.id;
  // test_zakat_filters' holdings: K18 lot 50, K21 products 20, K22 coins 20, K24 bars 62.208 → 135.486 g au
  await addLot(h.db, { karat: 'K18', weightGrams: '50.000', weightRemainingGrams: '50.000' });
  await addProduct(h.db, { karat: 'K21', weightGrams: '10.000', onHandQty: 2 });
  await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '5.000', onHandQty: 4 });
  await addUnitType(h.db, 'OUNCE', { karat: 'K24', weightGrams: '31.104', onHandQty: 2 });
});
afterAll(() => h.close());
beforeEach(async () => {
  await setOverride('2650.40');
  await maintenance(sql`DELETE FROM zakat_snapshots`);
});

const call = (method: 'GET' | 'POST', url: string, payload?: unknown, cookie: string | null = admin) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const snap = (body: Record<string, unknown> = {}, cookie: string | null = admin) =>
  call('POST', '/api/zakat/snapshots', { assessment_date: '2026-11-30', ...body }, cookie);
type Out = { id: string; integrity_ok: boolean; integrity_hash: string; assessment_date: string } & Record<string, unknown>;
const list = async (query = '') => {
  const res = await call('GET', `/api/zakat/snapshots${query}`);
  expect(res.statusCode).toBe(200);
  return res.json() as { items: Out[]; total: number };
};
const snapshotCount = async () => (await h.db.select().from(zakatSnapshots)).length;
const zakatLedger = () => ledgerRows(h.db, INVENTORY_EVENT.ZAKAT_SNAPSHOT_CREATED);
const ledgerCount = async () => (await ledgerRows(h.db)).length;
const detail0 = (res: { json(): { detail: Array<Record<string, unknown>> } }) => res.json().detail[0]!;

const ZERO = { products: '0.000', coins: '0.000', ounces: '0.000', lots: '0.000', used: '0.000' };
const HOLDINGS = {
  by_karat: [
    { karat: 'K18', grams_by_source: { ...ZERO, lots: '50.000' }, total_weight_grams: '50.000', au_grams: '37.500' },
    { karat: 'K21', grams_by_source: { ...ZERO, products: '20.000' }, total_weight_grams: '20.000', au_grams: '17.500' },
    { karat: 'K22', grams_by_source: { ...ZERO, coins: '20.000' }, total_weight_grams: '20.000', au_grams: '18.340' },
    { karat: 'K24', grams_by_source: { ...ZERO, ounces: '62.208' }, total_weight_grams: '62.208', au_grams: '62.146' },
  ],
  total_au_grams: '135.486',
};
const BREAKDOWN = Object.fromEntries(
  HOLDINGS.by_karat.map((b) => [b.karat, { ...b.grams_by_source, total_weight_grams: b.total_weight_grams, au_grams: b.au_grams }]),
);

describe('access', () => {
  const ROUTES = [
    ['GET', '/api/zakat', undefined],
    ['POST', '/api/zakat/snapshots', { assessment_date: '2026-11-30' }],
    ['GET', '/api/zakat/snapshots', undefined],
    ['GET', '/api/zakat/snapshots/x', undefined],
  ] as const;

  it.each(ROUTES)('%s %s: no session → 401, a cashier and an accountant → 403, nothing written', async (method, url, payload) => {
    const [snaps, ledger] = [await snapshotCount(), await ledgerCount()];
    for (const [cookie, status, text] of [
      [null, 401, 'Not authenticated'],
      [cashier, 403, 'Admin access required'],
      [accountant, 403, 'Admin access required'],
    ] as const) {
      const res = await call(method, url, payload, cookie);
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      expect(res.json()).toEqual({ detail: text });
    }
    expect([await snapshotCount(), await ledgerCount()]).toEqual([snaps, ledger]);
  });

  it('/api/zakat/ → 404; /api/zakat/snapshots/ → 404', async () => {
    expect((await call('GET', '/api/zakat/')).statusCode).toBe(404);
    expect((await call('GET', '/api/zakat/snapshots/')).statusCode).toBe(404);
  });

  it('a 101-character snapshot id → 414, before auth; 100 characters reach the route', async () => {
    expect((await call('GET', `/api/zakat/snapshots/${'x'.repeat(101)}`, undefined, null)).statusCode).toBe(414);
    expect((await call('GET', `/api/zakat/snapshots/${'x'.repeat(100)}`)).json()).toEqual({ detail: 'Snapshot not found' });
  });
});

describe('a NUL → 422 value_error, nothing written (R7)', () => {
  it("the path id → ['path', 'id']", async () => {
    const res = await call('GET', '/api/zakat/snapshots/a%00b');
    expect(res.statusCode).toBe(422);
    expect(detail0(res)).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
  });

  it("the notes → ['body', 'notes'], no snapshot row and no ledger row", async () => {
    const [snaps, ledger] = [await snapshotCount(), await ledgerCount()];
    const res = await snap({ notes: 'a\u0000b' });
    expect(res.statusCode).toBe(422);
    expect(detail0(res)).toMatchObject({ type: 'value_error', loc: ['body', 'notes'] });
    expect([await snapshotCount(), await ledgerCount()]).toEqual([snaps, ledger]);
  });
});

describe('GET /api/zakat (live)', () => {
  it("ZakatSummaryOut keys and order; source 'override'; nisab '85.000' from settings, then '200.000' after a settings change", async () => {
    const res = await call('GET', '/api/zakat');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      holdings: HOLDINGS,
      gold_rate_24k: '2650.40',
      gold_rate_source: 'override',
      gold_rate_is_stale: false,
      gold_rate_fetched_at: '2026-11-30T10:00:00.123000Z',
      nisab_grams: '85.000',
      meets_nisab: true,
      total_au_value_usd: '359092.09',
      zakat_au_grams: '3.387',
      zakat_value_usd: '8976.90',
    });
    expect(Object.keys(res.json() as object)).toEqual([
      'holdings', 'gold_rate_24k', 'gold_rate_source', 'gold_rate_is_stale', 'gold_rate_fetched_at', 'nisab_grams', 'meets_nisab',
      'total_au_value_usd', 'zakat_au_grams', 'zakat_value_usd',
    ]);
    await h.db.update(settings).set({ nisabGrams: '200.000' });
    try {
      expect((await call('GET', '/api/zakat')).json()).toMatchObject({ nisab_grams: '200.000', meets_nisab: false });
    } finally {
      await h.db.update(settings).set({ nisabGrams: '85.000' });
    }
  });

  it("with no override, the newest live rate: source 'live', 60 minutes old → stale", async () => {
    await clearRates();
    await seedRate(h.db, { rate24k: '100.00', ageMinutes: 60 });
    const body = (await call('GET', '/api/zakat')).json() as Record<string, unknown>;
    expect(body).toMatchObject({ gold_rate_24k: '100.00', gold_rate_source: 'live', gold_rate_is_stale: true, total_au_value_usd: '13548.60' });
  });

  it("no rate → 503 'No gold rate available — run the poller or seed a rate' on GET and POST; POST writes nothing", async () => {
    await clearRates();
    const [snaps, ledger] = [await snapshotCount(), await ledgerCount()];
    for (const res of [await call('GET', '/api/zakat'), await snap()]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ detail: 'No gold rate available — run the poller or seed a rate' });
    }
    expect([await snapshotCount(), await ledgerCount()]).toEqual([snaps, ledger]);
  });

  it("no settings row → 500 (Python's scalar_one), and the log names the fix: 'run the seed'", async () => {
    let out = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const app = await buildApp({ config: testConfig({ DATABASE_URL: h.url, ENVIRONMENT: 'development', LOG_LEVEL: 'error' }), logStream });
    const [row] = await h.db.select().from(settings);
    await h.db.delete(settings);
    try {
      expect((await app.inject({ method: 'GET', url: '/api/zakat', headers: { cookie: admin } })).statusCode).toBe(500);
    } finally {
      await h.db.insert(settings).values(row!);
      await app.close();
    }
    expect(out).toContain('settings row missing; run the seed');
  });
});

describe('POST /api/zakat/snapshots (I7: read and write agree)', () => {
  it.each([
    ['2650.40', '359092.09', '8976.90'],
    ['100.00', '13548.60', '338.70'],
  ])('at %s: 201 with integrity_ok true, then true on GET by id and in the list; the stored hash is zakatHash of the row', async (rate, value, zakat) => {
    await setOverride(rate);
    const res = await snap({ notes: 'year end' });
    expect(res.statusCode).toBe(201);
    const out = res.json() as Out;
    const [row] = await h.db.select().from(zakatSnapshots).where(eq(zakatSnapshots.id, out.id));
    expect(out).toEqual({
      id: row!.id,
      taken_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/),
      assessment_date: '2026-11-30',
      taken_by_user_id: adminId,
      notes: 'year end',
      gold_rate_24k_usd_per_gram: rate,
      gold_rate_source: 'override',
      nisab_grams_used: '85.000',
      total_au_grams: '135.486',
      total_au_value_usd: value,
      zakat_au_grams: '3.387',
      zakat_value_usd: zakat,
      meets_nisab: true,
      breakdown_by_karat: BREAKDOWN,
      integrity_hash: row!.integrityHash,
      integrity_ok: true,
    });
    expect(Object.keys(out)).toEqual([
      'id', 'taken_at', 'assessment_date', 'taken_by_user_id', 'notes', 'gold_rate_24k_usd_per_gram', 'gold_rate_source', 'nisab_grams_used',
      'total_au_grams', 'total_au_value_usd', 'zakat_au_grams', 'zakat_value_usd', 'meets_nisab', 'breakdown_by_karat', 'integrity_hash', 'integrity_ok',
    ]);
    expect(zakatHash(row!)).toBe(row!.integrityHash);
    expect(Object.keys(row!.breakdownByKarat as object)).toEqual(['K18', 'K21', 'K22', 'K24']); // the json column kept the written order
    const got = await call('GET', `/api/zakat/snapshots/${out.id}`);
    expect(got.json()).toEqual(out);
    expect((await list()).items).toEqual([out]);
  });

  it("ZAKAT_SNAPSHOT_CREATED payload exact, gold_rate_24k '2650.40'", async () => {
    const before = (await zakatLedger()).length;
    const out = (await snap()).json() as Out;
    const rows = await zakatLedger();
    expect(rows).toHaveLength(before + 1);
    const e = rows.at(-1)!;
    expect([e.actorUserId, e.refType, e.refId]).toEqual([adminId, 'zakat_snapshot', out.id]);
    expect(e.payload).toEqual({
      assessment_date: '2026-11-30',
      total_au_grams: '135.486',
      zakat_au_grams: '3.387',
      zakat_value_usd: '8976.90',
      gold_rate_24k: '2650.40',
      gold_rate_source: 'override',
      integrity_hash: out.integrity_hash,
    });
    expect(Object.keys(e.payload as object)).toEqual([
      'assessment_date', 'total_au_grams', 'zakat_au_grams', 'zakat_value_usd', 'gold_rate_24k', 'gold_rate_source', 'integrity_hash',
    ]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('two snapshots for one date are both kept', async () => {
    const a = (await snap()).json() as Out;
    const b = (await snap()).json() as Out;
    expect(a.id).not.toBe(b.id);
    const l = await list('?from_date=2026-11-30&to_date=2026-11-30');
    expect(l.total).toBe(2);
    expect(l.items.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('only assessment_date and notes come from the body: sent figures, hash, id and actor are ignored', async () => {
    const res = await snap({
      id: 'mine', taken_by_user_id: 'someone', integrity_hash: 'f'.repeat(64), zakat_value_usd: '0.00', total_au_grams: '0.000',
      meets_nisab: false, breakdown_by_karat: {}, gold_rate_24k_usd_per_gram: '1.00',
    });
    expect(res.statusCode).toBe(201);
    const out = res.json() as Out;
    expect(out).toMatchObject({
      taken_by_user_id: adminId, zakat_value_usd: '8976.90', total_au_grams: '135.486', meets_nisab: true,
      breakdown_by_karat: BREAKDOWN, gold_rate_24k_usd_per_gram: '2650.40', integrity_ok: true,
    });
    expect([out.id === 'mine', out.integrity_hash === 'f'.repeat(64)]).toEqual([false, false]);
  });

  it('two saves at once: both wait on the chain head, both 201, two rows each side, the chain intact', async () => {
    const [snaps, ledger] = [await snapshotCount(), (await zakatLedger()).length];
    const replies = await race(h, 'inventory_ledger_chain_head', '1', () => [snap(), snap()]);
    expect(replies.map((r) => r.statusCode)).toEqual([201, 201]);
    expect(replies.map((r) => (r.json() as Out).integrity_ok)).toEqual([true, true]);
    expect([await snapshotCount(), (await zakatLedger()).length]).toEqual([snaps + 2, ledger + 2]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('notes: 1000 four-byte characters are kept; 1001 → 422 string_too_long, nothing written', async () => {
    const ok = await snap({ notes: '😀'.repeat(1000) });
    expect(ok.statusCode).toBe(201);
    expect((ok.json() as Out).notes).toBe('😀'.repeat(1000));
    const [snaps, ledger] = [await snapshotCount(), await ledgerCount()];
    const long = await snap({ notes: 'x'.repeat(1001) });
    expect(long.statusCode).toBe(422);
    expect(detail0(long)).toMatchObject({ type: 'string_too_long', loc: ['body', 'notes'], ctx: { max_length: 1000 } });
    expect([await snapshotCount(), await ledgerCount()]).toEqual([snaps, ledger]);
  });

  it("assessment_date '2026-13-01' → the month text; '0000-06-01' → year 0; missing → missing", async () => {
    const month = await snap({ assessment_date: '2026-13-01' });
    expect(month.statusCode).toBe(422);
    expect(month.json()).toEqual({
      detail: [{
        type: 'date_from_datetime_parsing', loc: ['body', 'assessment_date'], msg: 'Input should be a valid date or datetime, month value is outside expected range of 1-12',
        input: '2026-13-01', ctx: { error: 'month value is outside expected range of 1-12' },
      }],
    });
    const zero = await snap({ assessment_date: '0000-06-01' });
    expect(zero.statusCode).toBe(422);
    expect(zero.json()).toEqual({
      detail: [{
        type: 'date_parsing', loc: ['body', 'assessment_date'], msg: 'Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range',
        input: '0000-06-01', ctx: { error: 'year 0 is out of range' },
      }],
    });
    const missing = await call('POST', '/api/zakat/snapshots', { notes: 'x' });
    expect(missing.statusCode).toBe(422);
    expect(detail0(missing)).toMatchObject({ type: 'missing', loc: ['body', 'assessment_date'], msg: 'Field required' });
    expect(await snapshotCount()).toBe(0);
  });
});

describe('reading snapshots', () => {
  /** A stored snapshot straight into the table, fingerprinted like the route does. */
  const insertSnapshot = async (id: string, assessmentDate: string, takenAt: string, breakdownByKarat: object = BREAKDOWN) => {
    const v: SnapshotValues = {
      assessmentDate, goldRate24KUsdPerGram: '2650.40', goldRateSource: 'override', nisabGramsUsed: '85.000', totalAuGrams: '135.486',
      totalAuValueUsd: '359092.09', zakatAuGrams: '3.387', zakatValueUsd: '8976.90', meetsNisab: true, breakdownByKarat,
    };
    await h.db.insert(zakatSnapshots).values({ id, takenAt, takenByUserId: adminId, notes: null, ...v, integrityHash: zakatHash(v) });
  };

  it('R22(a): a snapshot stored with the old 4-key breakdown still verifies and is returned as stored', async () => {
    const old = Object.fromEntries(
      Object.entries(BREAKDOWN).map(([k, e]) => [k, Object.fromEntries(Object.entries(e).filter(([f]) => f !== 'used'))]),
    );
    expect(Object.keys(old.K18!)).toEqual(['products', 'coins', 'ounces', 'lots', 'total_weight_grams', 'au_grams']);
    await insertSnapshot('old-4-key', '2031-01-01', '2031-01-01 10:00:00+00', old);
    const got = await call('GET', '/api/zakat/snapshots/old-4-key');
    expect(got.json()).toMatchObject({ breakdown_by_karat: old, integrity_ok: true });
    expect((await list()).items.find((x) => x.id === 'old-4-key')!.integrity_ok).toBe(true);
  });

  it('a zakat_value_usd edited under app.ledger_maintenance → integrity_ok false on get and list; the other row stays true', async () => {
    const a = (await snap()).json() as Out;
    const b = (await snap()).json() as Out;
    await maintenance(sql`UPDATE zakat_snapshots SET zakat_value_usd = 8976.91 WHERE id = ${a.id}`);
    const got = await call('GET', `/api/zakat/snapshots/${a.id}`);
    expect(got.json()).toMatchObject({ zakat_value_usd: '8976.91', integrity_ok: false });
    const byId = new Map((await list()).items.map((x) => [x.id, x.integrity_ok]));
    expect([byId.get(a.id), byId.get(b.id)]).toEqual([false, true]);
  });

  it('R3: a breakdown tampered to hold a float → 200 with integrity_ok false on get, and the list still answers 200', async () => {
    const a = (await snap()).json() as Out;
    const b = (await snap()).json() as Out;
    await maintenance(sql`UPDATE zakat_snapshots SET breakdown_by_karat = '{"K18":{"products":1.5}}' WHERE id = ${a.id}`);
    const got = await call('GET', `/api/zakat/snapshots/${a.id}`);
    expect(got.statusCode).toBe(200);
    expect(got.json()).toMatchObject({ breakdown_by_karat: { K18: { products: 1.5 } }, integrity_ok: false });
    const l = await list();
    expect(l.total).toBe(2);
    const byId = new Map(l.items.map((x) => [x.id, x.integrity_ok]));
    expect([byId.get(a.id), byId.get(b.id)]).toEqual([false, true]);
  });

  it('a taken_at tampered past year 9999 → 500 on get and list (house-wide: no timestamptz outside years 1–9999 is printed; Python cannot read it either)', async () => {
    const a = (await snap()).json() as Out;
    await maintenance(sql`UPDATE zakat_snapshots SET taken_at = '10000-01-01 00:00:00+00' WHERE id = ${a.id}`);
    expect((await call('GET', `/api/zakat/snapshots/${a.id}`)).statusCode).toBe(500);
    expect((await call('GET', '/api/zakat/snapshots')).statusCode).toBe(500);
  });

  it('from_date and to_date are inclusive on assessment_date', async () => {
    for (const d of ['2031-01-01', '2031-06-15', '2031-12-31']) expect((await snap({ assessment_date: d })).statusCode).toBe(201);
    const dates = async (q: string) => (await list(q)).items.map((x) => x.assessment_date).sort();
    expect(await dates('?from_date=2031-06-15')).toEqual(['2031-06-15', '2031-12-31']);
    expect(await dates('?to_date=2031-06-15')).toEqual(['2031-01-01', '2031-06-15']);
    expect(await dates('?from_date=2031-06-15&to_date=2031-06-15')).toEqual(['2031-06-15']);
    expect((await list('?from_date=2031-06-16&to_date=2031-12-30')).total).toBe(0);
  });

  it('newest taken_at first, then id DESC on a tie; {items, total} paged by page and page_size', async () => {
    await insertSnapshot('zs-a', '2032-01-01', '2032-01-01 10:00:00+00');
    await insertSnapshot('zs-b', '2032-01-01', '2032-01-01 10:00:00+00');
    await insertSnapshot('zs-c', '2032-01-01', '2032-01-01 11:00:00+00');
    const all = await list();
    expect(Object.keys(all)).toEqual(['items', 'total']);
    expect(all.items.map((x) => x.id)).toEqual(['zs-c', 'zs-b', 'zs-a']);
    expect(all.items.every((x) => x.integrity_ok)).toBe(true);
    const page2 = await list('?page=2&page_size=1');
    expect([page2.items.map((x) => x.id), page2.total]).toEqual([['zs-b'], 3]);
  });

  it('page_size 201 and page 0 → 422; an unknown id → 404 Snapshot not found', async () => {
    const size = await call('GET', '/api/zakat/snapshots?page_size=201');
    expect(size.statusCode).toBe(422);
    expect(detail0(size)).toMatchObject({ type: 'less_than_equal', loc: ['query', 'page_size'], ctx: { le: 200 } });
    const page = await call('GET', '/api/zakat/snapshots?page=0');
    expect(detail0(page)).toMatchObject({ type: 'greater_than_equal', loc: ['query', 'page'], ctx: { ge: 1 } });
    const date = await call('GET', '/api/zakat/snapshots?from_date=2026-02-30');
    expect(detail0(date)).toMatchObject({ type: 'date_from_datetime_parsing', loc: ['query', 'from_date'] });
    const unknown = await call('GET', '/api/zakat/snapshots/nope');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ detail: 'Snapshot not found' });
  });
});

// R22(a), owner decision 2026-12-04: a planned difference from Python, which ignores a bought used piece until it is polished or melted
describe('pending used pieces count under `used`', () => {
  const post = (url: string, payload: object) => h.app.inject({ method: 'POST', url, headers: { cookie: admin }, payload });
  const live = async () => (await call('GET', '/api/zakat')).json() as { holdings: typeof HOLDINGS; zakat_au_grams: string; total_au_value_usd: string; zakat_value_usd: string };
  const k22 = async () => (await live()).holdings.by_karat.find((b) => b.karat === 'K22')!;
  const piece = (over: Parameters<typeof addBuyback>[1] = {}) => addBuyback(h.db, { karat: 'K22', weightGrams: '5.000', buyPriceUsd: '400.00', ...over });

  it('a pending piece counts under its karat in the live figures and in a new snapshot, in the total au and in the zakat figures', async () => {
    await piece();
    // K22 coins 20 + used 5 = 25 g × 0.917 = 22.925; the total 135.486 − 18.340 + 22.925 = 140.071; zakat 3.502 g
    const body = await live();
    expect(body.holdings.by_karat.find((b) => b.karat === 'K22')).toEqual({
      karat: 'K22', grams_by_source: { ...ZERO, coins: '20.000', used: '5.000' }, total_weight_grams: '25.000', au_grams: '22.925',
    });
    expect(body).toMatchObject({ holdings: { total_au_grams: '140.071' }, total_au_value_usd: '371244.18', zakat_au_grams: '3.502', zakat_value_usd: '9281.70' });
    const out = (await snap()).json() as Out;
    expect(out).toMatchObject({ total_au_grams: '140.071', zakat_au_grams: '3.502', zakat_value_usd: '9281.70', integrity_ok: true });
    expect((out.breakdown_by_karat as Record<string, { used: string }>).K22!.used).toBe('5.000');
    expect(Object.keys((out.breakdown_by_karat as Record<string, object>).K22!)).toEqual(['products', 'coins', 'ounces', 'lots', 'used', 'total_weight_grams', 'au_grams']);
  });

  it('a melted piece is counted once, in lots; an undone melt puts it back in used', async () => {
    const before = await k22();
    const b = await piece({ weightGrams: '3.000' });
    expect((await k22()).grams_by_source.used).toBe(String((Number(before.grams_by_source.used) + 3).toFixed(3)));
    const melt = await post('/api/melts', { walkin_buyback_id: b.id });
    expect(melt.statusCode).toBe(201);
    const lotId = melt.json().id as string;
    expect((await k22()).grams_by_source).toEqual({ ...before.grams_by_source, lots: '3.000' });
    expect((await post(`/api/melts/${lotId}/undo`, { reason: 'seller came back' })).statusCode).toBe(200);
    expect((await k22()).grams_by_source).toEqual({ ...before.grams_by_source, used: String((Number(before.grams_by_source.used) + 3).toFixed(3)) });
  });

  it('a polished piece is counted once, in products', async () => {
    const before = await k22();
    const b = await piece({ weightGrams: '2.000' });
    const res = await post('/api/polish', { walkin_buyback_id: b.id, name_en: 'Polished ring', name_ar: '', category: 'Rings', margin_percent: '12.50', making_charge: '15.00' });
    expect(res.statusCode).toBe(201);
    expect((await k22()).grams_by_source).toEqual({ ...before.grams_by_source, products: '2.000' });
  });

  it('a buyback that is not a used piece never shows in used', async () => {
    const before = await k22();
    await piece({ kind: 'COIN', weightGrams: '9.000' });
    await piece({ weightGrams: null }); // a used piece without a weight cannot be counted
    expect((await k22()).grams_by_source).toEqual(before.grams_by_source);
  });
});

describe('pieces a PENDING order holds', () => {
  const pieces = async () => {
    const { holdings } = (await call('GET', '/api/zakat')).json() as { holdings: typeof HOLDINGS };
    return holdings.by_karat.map((k) => [k.karat, k.grams_by_source.products, k.grams_by_source.coins, k.grams_by_source.ounces]);
  };

  it('still count, live and in a snapshot; paying drops them, cancelling keeps them', async () => {
    const p = await addProduct(h.db, { karat: 'K18', weightGrams: '7.000', onHandQty: 1 });
    const c = await addUnitType(h.db, 'COIN', { karat: 'K18', weightGrams: '5.000', onHandQty: 1 });
    const o = await addUnitType(h.db, 'OUNCE', { karat: 'K18', weightGrams: '9.000', onHandQty: 1 });
    const order = async () => {
      const res = await postOrder(h.app, admin, {
        items: [{ product_id: p.id }, { item_kind: 'COIN', coin_type_id: c.id }, { item_kind: 'OUNCE', ounce_type_id: o.id }],
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<{ id: string }>().id;
    };
    const before = await pieces();
    expect(before).toContainEqual(['K18', '7.000', '5.000', '9.000']);

    const cancelled = await order();
    expect(await pieces()).toEqual(before);
    expect((await snap()).json().breakdown_by_karat.K18).toMatchObject({ products: '7.000', coins: '5.000', ounces: '9.000' });
    expect((await call('POST', `/api/orders/${cancelled}/cancel`, { reason: 'left' })).statusCode).toBe(200);
    expect(await pieces()).toEqual(before);

    expect((await call('POST', `/api/orders/${await order()}/pay`, { payment_method: 'CASH' })).statusCode).toBe(200);
    expect(await pieces()).toContainEqual(['K18', '0.000', '0.000', '0.000']);
  });
});
