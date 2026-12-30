import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { goldLots } from '../../../src/db/schema.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { addUser, adminCookie, harness, ledgerRows, login, sessionOf, type Harness } from '../../helpers/app.js';
import { addLot } from '../../helpers/catalog.js';

let h: Harness;
let admin: string;
let cashier: string;
const PW = 'Cashier-Pass-1';
const KEYS = ['id', 'karat', 'weight_grams', 'weight_remaining_grams', 'source', 'source_ref_type', 'source_ref_id', 'cost_basis_usd', 'acquired_at', 'notes', 'label', 'is_depleted', 'created_at', 'updated_at'];

beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: PW });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', PW));
});
afterAll(() => h.close());
beforeEach(async () => {
  await h.db.delete(goldLots);
});

type M = 'GET' | 'POST' | 'PATCH';
const call = (method: M, url: string, payload?: unknown, cookie: string | null = admin) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = (payload: unknown) => call('POST', '/api/lots', payload);
const lot = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const total = async () => (await ledgerRows(h.db)).length;

describe('access', () => {
  it('no session → 401; a cashier → 403 on every lots route', async () => {
    const l = await addLot(h.db);
    const routes: Array<[M, string]> = [['GET', '/api/lots'], ['GET', '/api/lots/totals'], ['GET', `/api/lots/${l.id}`], ['POST', '/api/lots'], ['PATCH', `/api/lots/${l.id}`]];
    for (const [m, url] of routes) {
      const body = m === 'GET' ? undefined : {};
      expect((await call(m, url, body, null)).statusCode).toBe(401);
      const res = await call(m, url, body, cashier);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
  });

  it('/api/lots/ → 404 for GET and POST', async () => {
    expect((await call('GET', '/api/lots/')).statusCode).toBe(404);
    expect((await call('POST', '/api/lots/', { karat: 'K18', weight_grams: '1', source: 'SEED' })).statusCode).toBe(404);
  });
});

describe('NUL', () => {
  it('in :id, in a query string and in a body text field → 422 value_error, nothing written', async () => {
    const before = await total();
    const inId = await call('GET', '/api/lots/a%00b');
    expect(inId.statusCode).toBe(422);
    expect(inId.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
    expect((await call('PATCH', '/api/lots/a%00b', {})).statusCode).toBe(422);
    const inQuery = await call('GET', '/api/lots?karat=a%00b');
    expect(inQuery.statusCode).toBe(422);
    expect(inQuery.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['query', 'karat'] });
    for (const bad of [{ karat: 'K1\u00008' }, { source: 'SE\u0000ED' }, { notes: 'a\u0000b' }]) {
      const res = await create({ karat: 'K18', weight_grams: '1', source: 'SEED', ...bad });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'value_error' });
    }
    expect(await h.db.select().from(goldLots)).toEqual([]);
    expect(await total()).toBe(before);
  });
});

describe('list', () => {
  it('non-depleted by default, newest acquired first', async () => {
    const a = await addLot(h.db, { acquiredAt: '2026-01-01T00:00:00Z' });
    const b = await addLot(h.db, { acquiredAt: '2026-03-01T00:00:00Z' });
    await addLot(h.db, { isDepleted: true, acquiredAt: '2026-05-01T00:00:00Z' });
    const res = await call('GET', '/api/lots');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['items', 'total', 'page', 'page_size']);
    expect(body.items.map((i: { id: string }) => i.id)).toEqual([b.id, a.id]);
    expect(Object.keys(body.items[0])).toEqual(KEYS);
    expect([body.total, body.page, body.page_size]).toEqual([2, 1, 20]);
  });

  it('include_depleted=true', async () => {
    await addLot(h.db);
    await addLot(h.db, { isDepleted: true });
    expect((await call('GET', '/api/lots?include_depleted=true')).json().total).toBe(2);
    expect((await call('GET', '/api/lots?include_depleted=false')).json().total).toBe(1);
  });

  it('karat and source filters, paging', async () => {
    await addLot(h.db, { karat: 'K21', source: 'SEED' });
    await addLot(h.db, { karat: 'K21', source: 'MELT' });
    await addLot(h.db, { karat: 'K24', source: 'SEED' });
    const ids = async (q: string) => (await call('GET', `/api/lots?${q}`)).json().total;
    expect(await ids('karat=K21')).toBe(2);
    expect(await ids('source=SEED')).toBe(2);
    expect(await ids('karat=K21&source=MELT')).toBe(1);
    const p2 = (await call('GET', '/api/lots?page_size=1&page=2')).json();
    expect([p2.items.length, p2.total, p2.page, p2.page_size]).toEqual([1, 3, 2, 1]);
    expect((await call('GET', '/api/lots?page=3&page_size=1')).json().items).toHaveLength(1);
    expect((await call('GET', '/api/lots?page=99999999999999999999')).json().items).toEqual([]);
  });

  it("karat=K99 and source=GIFT → 422 with Python's texts", async () => {
    expect((await call('GET', '/api/lots?karat=K99')).json()).toEqual({ detail: "Invalid karat 'K99'" });
    const res = await call('GET', '/api/lots?source=GIFT');
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "Invalid source 'GIFT'" });
  });

  it('page_size 200 → 200 (open point 2); 201 → 422', async () => {
    expect((await call('GET', '/api/lots?page_size=200')).statusCode).toBe(200);
    expect((await call('GET', '/api/lots?page_size=201')).statusCode).toBe(422);
    expect((await call('GET', '/api/lots?page_size=0')).statusCode).toBe(422);
    expect((await call('GET', '/api/lots?page=0')).statusCode).toBe(422);
  });
});

describe('totals', () => {
  it('per karat in karat order; depleted lots excluded', async () => {
    await addLot(h.db, { karat: 'K24', weightGrams: '5.000', weightRemainingGrams: '5.000' });
    await addLot(h.db, { karat: 'K18', weightGrams: '10.000', weightRemainingGrams: '4.000' });
    await addLot(h.db, { karat: 'K18', weightGrams: '20.000', weightRemainingGrams: '20.000' });
    await addLot(h.db, { karat: 'K18', weightGrams: '99.000', weightRemainingGrams: '0.000', isDepleted: true });
    const res = await call('GET', '/api/lots/totals');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      by_karat: [
        { karat: 'K18', total_remaining_grams: '24.000', total_original_grams: '30.000', lot_count: 2, cost_basis_remaining_usd: '0.00' },
        { karat: 'K24', total_remaining_grams: '5.000', total_original_grams: '5.000', lot_count: 1, cost_basis_remaining_usd: '0.00' },
      ],
      grand_total_remaining_grams: '29.000',
    });
  });

  it("cost remaining is Σ cost × remaining / weight, half-even: 5000 × 80/100 → '4000.00'; 100 × 1/3 → '33.33'", async () => {
    await addLot(h.db, { karat: 'K18', weightGrams: '100.000', weightRemainingGrams: '80.000', costBasisUsd: '5000.00' });
    await addLot(h.db, { karat: 'K21', weightGrams: '3.000', weightRemainingGrams: '1.000', costBasisUsd: '100.00' });
    // 0.125 sits exactly on a tie: half-even gives 0.12 (half-up would give 0.13)
    await addLot(h.db, { karat: 'K22', weightGrams: '8.000', weightRemainingGrams: '1.000', costBasisUsd: '1.00' });
    const by = (await call('GET', '/api/lots/totals')).json().by_karat as Array<{ karat: string; cost_basis_remaining_usd: string }>;
    expect(by.map((r) => [r.karat, r.cost_basis_remaining_usd])).toEqual([['K18', '4000.00'], ['K21', '33.33'], ['K22', '0.12']]);
  });

  it("a karat whose lots all weigh 0 has no cost to prorate (NULLIF): '0.00', not an error", async () => {
    await addLot(h.db, { karat: 'K22', weightGrams: '0.000', weightRemainingGrams: '0.000', costBasisUsd: '5.00' });
    const res = await call('GET', '/api/lots/totals');
    expect(res.statusCode).toBe(200);
    expect(res.json().by_karat).toEqual([{ karat: 'K22', total_remaining_grams: '0.000', total_original_grams: '0.000', lot_count: 1, cost_basis_remaining_usd: '0.00' }]);
  });

  it("grand total '0' with no lots, '83.000' with the seeded pair", async () => {
    expect((await call('GET', '/api/lots/totals')).json()).toEqual({ by_karat: [], grand_total_remaining_grams: '0' });
    await addLot(h.db, { karat: 'K18', weightGrams: '50.000', weightRemainingGrams: '50.000' });
    await addLot(h.db, { karat: 'K21', weightGrams: '33.000', weightRemainingGrams: '33.000' });
    expect((await call('GET', '/api/lots/totals')).json().grand_total_remaining_grams).toBe('83.000');
  });
});

describe('read', () => {
  it("one lot; GET unknown → 404 'Lot not found'", async () => {
    const l = await addLot(h.db, { notes: 'n' });
    const res = await call('GET', `/api/lots/${l.id}`);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(KEYS);
    expect(res.json()).toMatchObject({ id: l.id, notes: 'n', weight_grams: '10.000', cost_basis_usd: '0.00' });
    const miss = await call('GET', '/api/lots/nope');
    expect(miss.statusCode).toBe(404);
    expect(miss.json()).toEqual({ detail: 'Lot not found' });
  });
});

describe('create', () => {
  it("SEED and ADJUSTMENT → 201, remaining = weight, not depleted; LOT_CREATED {karat, weight_grams: '50.500', source, cost_basis_usd: '4000.00'}", async () => {
    for (const source of ['SEED', 'ADJUSTMENT']) {
      const res = await create({ karat: 'K21', weight_grams: '50.5', source, cost_basis_usd: '4000', notes: 'opening' });
      expect(res.statusCode).toBe(201);
      const b = res.json();
      expect(Object.keys(b)).toEqual(KEYS);
      expect(b).toMatchObject({ karat: 'K21', weight_grams: '50.500', weight_remaining_grams: '50.500', source, cost_basis_usd: '4000.00', notes: 'opening', is_depleted: false, source_ref_type: null });
      const ev = (await ledgerRows(h.db, INVENTORY_EVENT.LOT_CREATED)).at(-1)!;
      expect(ev).toMatchObject({ refType: 'gold_lot', refId: b.id });
      expect(ev.payload).toEqual({ karat: 'K21', weight_grams: '50.500', source, cost_basis_usd: '4000.00' });
    }
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });

  it("a label is the owner's name for the lot: trimmed, blank is null, over 80 characters → 422", async () => {
    expect((await create({ karat: 'K21', weight_grams: '20', source: 'SEED', label: '  Safe box 1  ' })).json().label).toBe('Safe box 1');
    expect((await create({ karat: 'K21', weight_grams: '20', source: 'SEED', label: '   ' })).json().label).toBeNull();
    expect((await create({ karat: 'K21', weight_grams: '20', source: 'SEED' })).json().label).toBeNull();
    expect((await create({ karat: 'K21', weight_grams: '20', source: 'SEED', label: 'x'.repeat(81) })).statusCode).toBe(422);
  });

  it('the default cost is scaled: {cost_basis_usd: "0.00"} in the reply and the ledger payload', async () => {
    const res = await create({ karat: 'K18', weight_grams: '1', source: 'SEED' });
    expect(res.json().cost_basis_usd).toBe('0.00');
    expect((await ledgerRows(h.db, INVENTORY_EVENT.LOT_CREATED)).at(-1)!.payload).toMatchObject({ cost_basis_usd: '0.00' });
  });

  it("BUYBACK, MELT, SUPPLIER → 422 with the exact 'cannot be created via this endpoint' text", async () => {
    const before = await total();
    for (const source of ['BUYBACK', 'MELT', 'SUPPLIER']) {
      const res = await create({ karat: 'K18', weight_grams: '1', source });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({
        detail: `Source '${source}' cannot be created via this endpoint; use the buyback / supplier purchase / melt endpoints (Phases 3–6).`,
      });
    }
    expect(await h.db.select().from(goldLots)).toEqual([]);
    expect(await total()).toBe(before);
  });

  it("GIFT → \"Invalid source 'GIFT'\"; K99 → \"Invalid karat 'K99'\"; karat is checked first", async () => {
    expect((await create({ karat: 'K18', weight_grams: '1', source: 'GIFT' })).json()).toEqual({ detail: "Invalid source 'GIFT'" });
    expect((await create({ karat: 'K99', weight_grams: '1', source: 'SEED' })).json()).toEqual({ detail: "Invalid karat 'K99'" });
    expect((await create({ karat: 'K99', weight_grams: '1', source: 'GIFT' })).json()).toEqual({ detail: "Invalid karat 'K99'" });
  });

  it("I4: weight '0', '1.2345', '10000000' and cost '-1' → 422 with Pydantic's types", async () => {
    const type = async (over: object) => {
      const res = await create({ karat: 'K18', weight_grams: '1', source: 'SEED', ...over });
      expect(res.statusCode).toBe(422);
      return res.json().detail[0] as { type: string; loc: string[] };
    };
    expect(await type({ weight_grams: '0' })).toMatchObject({ type: 'greater_than', loc: ['body', 'weight_grams'] });
    expect(await type({ weight_grams: '1.2345' })).toMatchObject({ type: 'decimal_max_places' });
    expect(await type({ weight_grams: '10000000' })).toMatchObject({ type: 'decimal_whole_digits' });
    expect(await type({ cost_basis_usd: '-1' })).toMatchObject({ type: 'greater_than_equal', loc: ['body', 'cost_basis_usd'] });
    expect(await type({ weight_grams: undefined })).toMatchObject({ type: 'missing' });
    expect(await h.db.select().from(goldLots)).toEqual([]);
  });

  it('acquired_at with Z or an offset is stored; zone-less is UTC; 2026-02-30 → 422', async () => {
    const at = async (v: string) => {
      const res = await create({ karat: 'K18', weight_grams: '1', source: 'SEED', acquired_at: v });
      return res.statusCode === 201 ? new Date((await lot(res.json().id)).acquiredAt as string).toISOString() : res;
    };
    expect(await at('2026-03-01T10:00:00Z')).toBe('2026-03-01T10:00:00.000Z');
    expect(await at('2026-03-01T10:00:00+03:00')).toBe('2026-03-01T07:00:00.000Z');
    expect(await at('2026-03-01T10:00:00')).toBe('2026-03-01T10:00:00.000Z');
    const bad = (await at('2026-02-30')) as { statusCode: number; json(): { detail: Array<{ type: string; loc: string[] }> } };
    expect(bad.statusCode).toBe(422);
    expect(bad.json().detail[0]).toMatchObject({
      type: 'datetime_from_date_parsing',
      loc: ['body', 'acquired_at'],
      msg: 'Input should be a valid datetime or date, invalid datetime',
      ctx: { error: 'invalid datetime' },
    });
    const unset = await create({ karat: 'K18', weight_grams: '1', source: 'SEED', acquired_at: null });
    expect((await lot(unset.json().id)).acquiredAt).not.toBeNull();
  });

  it('an instant Postgres cannot store or print back (year 0, the edges) is a 422 and writes nothing', async () => {
    const lots = (await h.db.select().from(goldLots)).length;
    const ledger = await total();
    for (const v of ['0000-01-01', '9999-12-31T23:59:59-01:00']) {
      const res = await create({ karat: 'K18', weight_grams: '1', source: 'SEED', acquired_at: v });
      expect(res.statusCode, v).toBe(422);
      expect(res.json().detail[0]).toMatchObject({
        type: 'datetime_from_date_parsing',
        loc: ['body', 'acquired_at'],
        msg: 'Input should be a valid datetime or date, invalid datetime',
        ctx: { error: 'invalid datetime' },
      });
    }
    expect((await h.db.select().from(goldLots)).length).toBe(lots);
    expect(await total()).toBe(ledger);
  });
});

describe('notes', () => {
  it('PATCH takes the row lock only when it will write: notes wait for a writer, an empty body does not', async () => {
    const l = await addLot(h.db);
    let release = (): void => undefined;
    let isLocked = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    const locked = new Promise<void>((r) => (isLocked = r));
    const holder = h.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM gold_lots WHERE id = ${l.id} FOR NO KEY UPDATE`);
      isLocked();
      await held;
    });
    await locked;
    const settled = (p: Promise<unknown>) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 500))]);
    const waiting = Promise.resolve().then(() => call('PATCH', `/api/lots/${l.id}`, { notes: 'after the writer' }));
    let empty: boolean | undefined;
    let blocked: boolean | undefined;
    try {
      empty = await settled(call('PATCH', `/api/lots/${l.id}`, {}));
      blocked = !(await settled(waiting));
    } finally {
      release();
      await holder;
    }
    expect(empty).toBe(true);
    expect(blocked).toBe(true);
    expect((await waiting).statusCode).toBe(200);
    expect((await lot(l.id)).notes).toBe('after the writer');
  });

  it('PATCH notes: changes notes and updated_at, no ledger row', async () => {
    const l = await addLot(h.db, { notes: 'old', updatedAt: '2020-01-01T00:00:00Z' });
    const before = await total();
    const res = await call('PATCH', `/api/lots/${l.id}`, { notes: 'new' });
    expect(res.statusCode).toBe(200);
    expect(res.json().notes).toBe('new');
    const row = await lot(l.id);
    expect(row.notes).toBe('new');
    expect(new Date(row.updatedAt as string).getTime()).toBeGreaterThan(new Date('2021-01-01').getTime());
    expect(await total()).toBe(before);
  });

  it('null clears (a lot with notes set first)', async () => {
    const l = await addLot(h.db, { notes: 'something' });
    const res = await call('PATCH', `/api/lots/${l.id}`, { notes: null });
    expect(res.json().notes).toBeNull();
    expect((await lot(l.id)).notes).toBeNull();
  });

  it('{} and the same notes → no write', async () => {
    const l = await addLot(h.db, { notes: 'same', updatedAt: '2020-01-01T00:00:00Z' });
    for (const body of [{}, { notes: 'same' }]) {
      const res = await call('PATCH', `/api/lots/${l.id}`, body);
      expect(res.statusCode).toBe(200);
      expect(res.json().notes).toBe('same');
      expect(new Date((await lot(l.id)).updatedAt as string).toISOString()).toBe('2020-01-01T00:00:00.000Z');
    }
  });

  it('weight_grams in the body is ignored; every writable key (notes) reaches its own column', async () => {
    const l = await addLot(h.db, { notes: 'a' });
    const res = await call('PATCH', `/api/lots/${l.id}`, { notes: 'b', weight_grams: '99', karat: 'K24', cost_basis_usd: '5', source: 'MELT', is_depleted: true });
    expect(res.statusCode).toBe(200);
    const row = await lot(l.id);
    expect(row).toMatchObject({ notes: 'b', weightGrams: l.weightGrams, karat: 'K18', costBasisUsd: '0.00', source: 'SEED', isDepleted: false, weightRemainingGrams: l.weightRemainingGrams });
  });

  it('404 for an unknown lot, with or without notes', async () => {
    for (const body of [{ notes: 'x' }, {}]) {
      const res = await call('PATCH', '/api/lots/nope', body);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ detail: 'Lot not found' });
    }
  });
});
