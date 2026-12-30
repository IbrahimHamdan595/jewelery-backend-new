import { eq, getTableColumns } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { coinTypes, ounceTypes } from '../../../src/db/schema.js';
import { COIN_KIND, OUNCE_KIND, type UnitKind } from '../../../src/routes/catalog/unit-types.js';
import { adminCookie, cashierCookie, harness, ledgerRows, roleCookie, seedRate, type Harness } from '../../helpers/app.js';
import { addUnitType } from '../../helpers/catalog.js';

let h: Harness;
let admin: string;
let cashier: string;

// The 1 s rate cache is per app: the live rate is seeded once, before the first read; later changes go through the override routes.
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  await seedRate(h.db, { rate24k: '100.00' });
});
afterAll(() => h.close());

type M = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const send = (app: Harness['app'], method: M, url: string, payload?: unknown, cookie: string | null = admin) =>
  app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const call = (method: M, url: string, payload?: unknown, cookie: string | null = admin) => send(h.app, method, url, payload, cookie);
let seq = 0;
const uniq = () => `u${++seq}-${Math.random().toString(36).slice(2, 8)}`;

const KEYS = [
  'id', 'code', 'name_en', 'name_ar', 'karat', 'weight_grams', 'markup_per_gram', 'margin_mode', 'margin_value',
  'on_hand_qty', 'min_stock_qty', 'photo_url', 'is_active', 'created_at', 'updated_at',
];
const PRICE_KEYS = ['type_id', 'code', 'gold_rate_24k', 'effective_rate', 'metal_value', 'margin_amount', 'final_price', 'on_hand_qty', 'rate_source', 'rate_is_stale'];

describe('the cast', () => {
  it('coin_types and ounce_types have identical columns', () => {
    const shape = (t: typeof coinTypes) => Object.entries(getTableColumns(t)).map(([k, c]) => [k, c.name, c.getSQLType(), c.notNull, c.hasDefault]);
    expect(shape(ounceTypes as unknown as typeof coinTypes)).toEqual(shape(coinTypes));
  });
});

describe.each([
  ['/api/coins', 'COIN', 'Coin type'],
  ['/api/ounces', 'OUNCE', 'Ounce type'],
] as const)('no rate yet: %s', (base, which, noun) => {
  it('404 before 503; no rate → 503; a stale live rate shows rate_is_stale true', async () => {
    const h2 = await harness();
    try {
      const cookie = await adminCookie(h2.app);
      const unit = await addUnitType(h2.db, which);
      const missing = await send(h2.app, 'GET', `${base}/nope/price`, undefined, cookie);
      expect([missing.statusCode, missing.json()]).toEqual([404, { detail: `${noun} not found` }]);
      const none = await send(h2.app, 'GET', `${base}/${unit.id}/price`, undefined, cookie);
      expect([none.statusCode, none.json()]).toEqual([503, { detail: 'No gold rate available yet. Refresh the rate or set an override.' }]);
      await seedRate(h2.db, { rate24k: '100.00', ageMinutes: 24 * 60 });
      h2.app.goldRates.invalidate();
      const stale = await send(h2.app, 'GET', `${base}/${unit.id}/price`, undefined, cookie);
      expect(stale.json()).toMatchObject({ rate_source: 'live', rate_is_stale: true });
    } finally {
      await h2.close();
    }
  });
});

describe.each([
  ['coins', '/api/coins', COIN_KIND, 'Coin type', 'FN-COIN-', 'coin_type', 'COIN_TYPE_CREATED', 'COIN_TYPE_UPDATED'],
  ['ounces', '/api/ounces', OUNCE_KIND, 'Ounce type', 'FN-OZ-', 'ounce_type', 'OUNCE_TYPE_CREATED', 'OUNCE_TYPE_UPDATED'],
] as Array<[string, string, UnitKind, string, string, string, string, string]>)('/api/%s', (_name, base, kind, noun, prefix, refType, createdEvent, updatedEvent) => {
  const which = kind.codeKind;
  const create = (payload: unknown, cookie: string | null = admin) => call('POST', base, payload, cookie);
  const patch = (id: string, payload: unknown) => call('PATCH', `${base}/${id}`, payload);
  const row = async (id: string) => (await h.db.select().from(kind.table).where(eq(kind.table.id, id)))[0];
  const rowCount = async () => (await h.db.select().from(kind.table)).length;
  const total = async () => (await ledgerRows(h.db)).length;
  const eventsOf = async (id: string, type?: string) => (await ledgerRows(h.db, type)).filter((r) => r.refId === id && (type === undefined || r.refType === refType));
  const valid = (over: Record<string, unknown> = {}) => ({
    code: uniq(), name_en: 'Lira', karat: 'K22', weight_grams: '8', markup_per_gram: '1.5', margin_mode: 'USD', margin_value: '10', ...over,
  });
  const made = async (over: Record<string, unknown> = {}) => (await create(valid(over))).json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const setOverride = (rate: string) => call('POST', '/api/gold-price/override', { rate_24k: rate, reason: 'unit test', confirm: true });
  const clearOverride = () => call('DELETE', '/api/gold-price/override');

  describe('access', () => {
    it('no session → 401', async () => {
      for (const [m, url] of [['GET', base], ['GET', `${base}/x`], ['GET', `${base}/x/price`], ['POST', base], ['PATCH', `${base}/x`], ['DELETE', `${base}/x`]] as Array<[M, string]>) {
        expect((await call(m, url, m === 'POST' || m === 'PATCH' ? {} : undefined, null)).statusCode).toBe(401);
      }
    });

    it('the margin and markup are confidential: null for CASHIER and SALES, the figures for ADMIN and ACCOUNTANT; the price is the same', async () => {
      const u = await addUnitType(h.db, which, { karat: 'K24', weightGrams: '2.000', markupPerGram: '1.5000', marginMode: 'USD', marginValue: '10.00' });
      const hidden = { markup_per_gram: null, margin_mode: null, margin_value: null };
      const shown = { markup_per_gram: '1.5000', margin_mode: 'USD', margin_value: '10.00' };
      const prices = new Set<string>();
      for (const [role, want, amount] of [['CASHIER', hidden, null], ['SALES', hidden, null], ['ADMIN', shown, '10.00'], ['ACCOUNTANT', shown, '10.00']] as const) {
        const cookie = await roleCookie(h.app, h.db, role);
        const get = async (url: string) => (await call('GET', url, undefined, cookie)).json();
        expect(await get(`${base}/${u.id}`), role).toMatchObject(want);
        expect((await get(`${base}?search=${u.code}`)).items, role).toEqual([expect.objectContaining(want)]);
        const price = await get(`${base}/${u.id}/price`);
        expect(price.margin_amount, role).toBe(amount);
        prices.add(price.final_price);
      }
      expect([...prices]).toEqual([expect.stringMatching(/^\d+\.\d{2}$/)]);
    });

    it('a cashier lists, reads and prices; writes → 403', async () => {
      const u = await addUnitType(h.db, which);
      const before = await total();
      for (const url of [base, `${base}/${u.id}`, `${base}/${u.id}/price`]) expect((await call('GET', url, undefined, cashier)).statusCode).toBe(200);
      for (const [m, url, body] of [['POST', base, valid()], ['PATCH', `${base}/${u.id}`, { name_en: 'x' }], ['DELETE', `${base}/${u.id}`, undefined]] as Array<[M, string, unknown]>) {
        const res = await call(m, url, body, cashier);
        expect([res.statusCode, res.json()]).toEqual([403, { detail: 'Admin access required' }]);
      }
      expect(await total()).toBe(before);
      expect((await row(u.id))?.isActive).toBe(true);
    });
  });

  describe('routes', () => {
    it('a trailing slash → 404 on GET and POST', async () => {
      for (const m of ['GET', 'POST'] as M[]) expect((await call(m, `${base}/`, m === 'POST' ? valid() : undefined)).statusCode).toBe(404);
    });

    it('a NUL in :id, in a query string and in a body text field → 422 value_error, nothing written', async () => {
      const u = await addUnitType(h.db, which);
      const before = await total();
      const n = await rowCount();
      for (const [m, url] of [['GET', `${base}/a%00b`], ['GET', `${base}/a%00b/price`], ['PATCH', `${base}/a%00b`], ['DELETE', `${base}/a%00b`]] as Array<[M, string]>) {
        const res = await call(m, url, m === 'PATCH' ? {} : undefined);
        expect(res.statusCode).toBe(422);
        expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
      }
      const q = await call('GET', `${base}?search=a%00b`);
      expect(q.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['query', 'search'] });
      for (const key of ['code', 'name_en', 'name_ar', 'karat', 'margin_mode']) {
        const res = await create(valid({ [key]: 'a\u0000b' }));
        expect(res.statusCode).toBe(422);
        expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', key] });
      }
      for (const key of ['name_en', 'name_ar', 'karat', 'margin_mode']) expect((await patch(u.id, { [key]: 'a\u0000b' })).statusCode).toBe(422);
      expect(await rowCount()).toBe(n);
      expect(await total()).toBe(before);
      expect(await row(u.id)).toEqual(u);
    });

    it('control characters and surrounding spaces in photo_url → 422, nothing written (create and PATCH)', async () => {
      const u = await addUnitType(h.db, which);
      const before = await total();
      const n = await rowCount();
      for (const url of ['https://x.test/a\u0000b', '\u0000https://x.test/a.jpg', ' https://x.test/a.jpg', 'https://x.test/a\tb']) {
        for (const res of [await create(valid({ photo_url: url })), await patch(u.id, { photo_url: url })]) {
          expect(res.statusCode).toBe(422);
          expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', 'photo_url'] });
        }
      }
      expect((await create(valid({ photo_url: 'ftp://x.test/a.jpg' }))).json().detail[0]).toMatchObject({ type: 'url_scheme' });
      expect(await rowCount()).toBe(n);
      expect(await total()).toBe(before);
      expect((await row(u.id))?.photoUrl).toBeNull();
    });
  });

  describe('list', () => {
    it('newest first, id breaks ties; page 2 of size 2; total counts every filtered row', async () => {
      const t = uniq();
      const a = await addUnitType(h.db, which, { id: `${t}-a`, nameEn: t, createdAt: '2026-01-01T00:00:00Z' });
      const b = await addUnitType(h.db, which, { id: `${t}-b`, nameEn: t, createdAt: '2026-01-01T00:00:00Z' });
      const c = await addUnitType(h.db, which, { id: `${t}-c`, nameEn: t, createdAt: '2026-02-01T00:00:00Z' });
      const all = (await call('GET', `${base}?search=${t}`)).json();
      expect(all.items.map((i: { id: string }) => i.id)).toEqual([c.id, b.id, a.id]);
      expect(all).toMatchObject({ total: 3, page: 1, page_size: 50 });
      expect(Object.keys(all.items[0])).toEqual([...KEYS, 'held_qty']);
      const p2 = (await call('GET', `${base}?search=${t}&page=2&page_size=2`)).json();
      expect([p2.items.map((i: { id: string }) => i.id), p2.total, p2.page, p2.page_size]).toEqual([[a.id], 3, 2, 2]);
    });

    it('search on code or name, wildcards literal', async () => {
      const t = uniq();
      const byCode = await addUnitType(h.db, which, { code: `${t}-CODE`, nameEn: 'plain' });
      const byName = await addUnitType(h.db, which, { nameEn: `Big ${t.toUpperCase()} one` });
      const ids = async (s: string) => (await call('GET', `${base}?search=${encodeURIComponent(s)}`)).json().items.map((i: { id: string }) => i.id).sort();
      expect(await ids(t)).toEqual([byCode.id, byName.id].sort());
      const pct = await addUnitType(h.db, which, { nameEn: `100%_${t}` });
      await addUnitType(h.db, which, { nameEn: `100xx${t}` });
      expect(await ids('0%_')).toEqual([pct.id]);
      expect(await ids('\\')).toEqual([]);
    });

    it('is_active true and false filter; absent lists both', async () => {
      const t = uniq();
      const on = await addUnitType(h.db, which, { nameEn: t });
      const off = await addUnitType(h.db, which, { nameEn: t, isActive: false });
      const ids = async (q: string) => (await call('GET', `${base}?search=${t}${q}`)).json().items.map((i: { id: string }) => i.id).sort();
      expect(await ids('&is_active=true')).toEqual([on.id]);
      expect(await ids('&is_active=false')).toEqual([off.id]);
      expect(await ids('')).toEqual([on.id, off.id].sort());
    });

    it('page_size 201 → 422; 200 passes', async () => {
      const res = await call('GET', `${base}?page_size=201`);
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'less_than_equal', loc: ['query', 'page_size'] });
      expect((await call('GET', `${base}?page_size=200`)).statusCode).toBe(200);
    });
  });

  describe('read', () => {
    it(`GET unknown → 404 '${noun} not found'`, async () => {
      const res = await call('GET', `${base}/nope`);
      expect([res.statusCode, res.json()]).toEqual([404, { detail: `${noun} not found` }]);
    });

    it('GET one returns the UnitTypeOut keys', async () => {
      const u = await addUnitType(h.db, which, { minStockQty: 2, photoUrl: 'https://x.test/a.jpg' });
      const res = (await call('GET', `${base}/${u.id}`)).json();
      expect(Object.keys(res)).toEqual([...KEYS, 'held_qty']);
      expect(res).toMatchObject({ id: u.id, weight_grams: '8.000', markup_per_gram: '1.5000', margin_value: '10.00', min_stock_qty: 2, on_hand_qty: 0, is_active: true });
      expect(res.created_at).toMatch(/Z$/);
    });
  });

  describe('create', () => {
    it(`auto code ${prefix}22K-0001; blank code is auto`, async () => {
      const first = await create({ ...valid(), code: undefined });
      expect(first.statusCode).toBe(201);
      expect(Object.keys(first.json())).toEqual(KEYS);
      expect(first.json().code).toBe(`${prefix}22K-0001`);
      expect((await create(valid({ code: '' }))).json().code).toBe(`${prefix}22K-0002`);
      expect((await create(valid({ code: null }))).json().code).toBe(`${prefix}22K-0003`);
    });

    it('a client code is kept', async () => {
      const code = uniq();
      const res = await create(valid({ code }));
      expect([res.statusCode, res.json().code]).toEqual([201, code]);
    });

    it('code: 255 characters pass, 256 → string_too_long {max_length: 255}, nothing written', async () => {
      const before = await total();
      const n = await rowCount();
      const ok = await create(valid({ code: 'c'.repeat(255) }));
      expect(ok.statusCode).toBe(201);
      const res = await create(valid({ code: 'c'.repeat(256) }));
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toEqual([
        { type: 'string_too_long', loc: ['body', 'code'], msg: 'String should have at most 255 characters', input: 'c'.repeat(256), ctx: { max_length: 255 } },
      ]);
      expect(await rowCount()).toBe(n + 1);
      expect(await total()).toBe(before + 1);
    });

    it('a taken client code → 409 with the noun, nothing written', async () => {
      const code = uniq();
      await create(valid({ code }));
      const before = await total();
      const n = await rowCount();
      const res = await create(valid({ code }));
      expect([res.statusCode, res.json()]).toEqual([409, { detail: `${noun} with code '${code}' already exists` }]);
      expect(await rowCount()).toBe(n);
      expect(await total()).toBe(before);
    });

    it('an auto code a hand-picked code already took is skipped (…-0001 taken → …-0002)', async () => {
      await addUnitType(h.db, which, { code: `${prefix}24K-0001`, karat: 'K24' });
      const res = await create(valid({ code: undefined, karat: 'K24' }));
      expect([res.statusCode, res.json().code]).toEqual([201, `${prefix}24K-0002`]);
    });

    it('hand-picked …-0001 to …-0003 → an auto create answers 409 after 3 attempts, nothing written; the next one succeeds', async () => {
      for (const i of [1, 2, 3]) await addUnitType(h.db, which, { code: `${prefix}18K-000${i}`, karat: 'K18' });
      const before = await total();
      const n = await rowCount();
      const res = await create(valid({ code: undefined, karat: 'K18' }));
      expect([res.statusCode, res.json()]).toEqual([409, { detail: `${noun} with code '${prefix}18K-0003' already exists` }]);
      expect(await rowCount()).toBe(n);
      expect(await total()).toBe(before);
      expect((await create(valid({ code: undefined, karat: 'K18' }))).json().code).toBe(`${prefix}18K-0004`);
    });

    it('race: two creates with one client code → one 201, one 409', async () => {
      const code = uniq();
      const rs = await Promise.all([create(valid({ code })), create(valid({ code }))]);
      expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect((await h.db.select().from(kind.table).where(eq(kind.table.code, code))).length).toBe(1);
      expect((await eventsOf(rs.find((r) => r.statusCode === 201)!.json().id)).length).toBe(1);
    });

    it("karat K99 → 422 \"Invalid karat 'K99'\"; margin_mode FLAT → 422 \"Invalid margin_mode 'FLAT'\"; the karat is checked first", async () => {
      const before = await total();
      const n = await rowCount();
      const k = await create(valid({ karat: 'K99' }));
      expect([k.statusCode, k.json()]).toEqual([422, { detail: "Invalid karat 'K99'" }]);
      const m = await create(valid({ margin_mode: 'FLAT' }));
      expect([m.statusCode, m.json()]).toEqual([422, { detail: "Invalid margin_mode 'FLAT'" }]);
      expect((await create(valid({ karat: 'K99', margin_mode: 'FLAT' }))).json()).toEqual({ detail: "Invalid karat 'K99'" });
      expect(await rowCount()).toBe(n);
      expect(await total()).toBe(before);
    });

    it("ledger CREATED {code, karat, weight_grams '8.000', markup_per_gram '1.5000', margin_mode, margin_value '10.00'}", async () => {
      const u = await made();
      const [e, ...rest] = await eventsOf(u.id);
      expect(rest).toEqual([]);
      expect(e).toMatchObject({
        eventType: createdEvent, refType,
        payload: { code: u.code, karat: 'K22', weight_grams: '8.000', markup_per_gram: '1.5000', margin_mode: 'USD', margin_value: '10.00' },
      });
    });

    it('the defaults are scaled: markup_per_gram 0.0000, margin_value 0.00, name_ar empty, min_stock_qty and photo_url null', async () => {
      const res = await create({ code: uniq(), name_en: 'Bare', karat: 'K21', weight_grams: '1', margin_mode: 'PERCENT' });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ markup_per_gram: '0.0000', margin_value: '0.00', name_ar: '', min_stock_qty: null, photo_url: null, on_hand_qty: 0, is_active: true });
      expect((await eventsOf(res.json().id))[0]?.payload).toMatchObject({ markup_per_gram: '0.0000', margin_value: '0.00' });
    });
  });

  describe('I4 on create and update', () => {
    const cases: Array<[string, unknown, string]> = [
      ['weight_grams', '0', 'greater_than'],
      ['weight_grams', '-5', 'greater_than'],
      ['weight_grams', '1.2345', 'decimal_max_places'],
      ['min_stock_qty', -1, 'greater_than_equal'],
      ['margin_value', '-1', 'greater_than_equal'],
      ['name_en', '', 'string_too_short'],
    ];
    it.each(cases)('%s %j → 422 %s, on create and PATCH, nothing written', async (key, value, type) => {
      const u = await addUnitType(h.db, which);
      const before = await total();
      const n = await rowCount();
      for (const res of [await create(valid({ [key]: value })), await patch(u.id, { [key]: value })]) {
        expect(res.statusCode).toBe(422);
        expect(res.json().detail[0]).toMatchObject({ type, loc: ['body', key], input: value });
      }
      expect(await rowCount()).toBe(n);
      expect(await row(u.id)).toEqual(u);
      expect(await total()).toBe(before);
    });

    it.each([
      ['weight_grams', '10000000', 'decimal_whole_digits', 'Decimal input should have no more than 7 digits before the decimal point', { whole_digits: 7 }],
      ['markup_per_gram', '1000000', 'decimal_whole_digits', 'Decimal input should have no more than 6 digits before the decimal point', { whole_digits: 6 }],
      ['markup_per_gram', '0.12345', 'decimal_max_places', 'Decimal input should have no more than 4 decimal places', { decimal_places: 4 }],
      ['margin_value', '10000000000', 'decimal_whole_digits', 'Decimal input should have no more than 10 digits before the decimal point', { whole_digits: 10 }],
      ['margin_value', '1.234', 'decimal_max_places', 'Decimal input should have no more than 2 decimal places', { decimal_places: 2 }],
    ])('precision: %s %s → the exact 422 (never a Postgres 22003)', async (key, value, type, msg, ctx) => {
      const u = await addUnitType(h.db, which);
      const n = await rowCount();
      for (const res of [await create(valid({ [key]: value })), await patch(u.id, { [key]: value })]) {
        expect(res.statusCode).toBe(422);
        expect(res.json().detail).toEqual([{ type, loc: ['body', key], msg, input: value, ctx }]);
      }
      expect(await rowCount()).toBe(n);
    });

    it("a negative markup_per_gram '-3' is accepted (signed)", async () => {
      const res = await create(valid({ markup_per_gram: '-3' }));
      expect([res.statusCode, res.json().markup_per_gram]).toEqual([201, '-3.0000']);
      const u = await addUnitType(h.db, which);
      expect((await patch(u.id, { markup_per_gram: '-0.5' })).json().markup_per_gram).toBe('-0.5000');
    });

    it('min_stock_qty over the int4 maximum and a string "4" are refused', async () => {
      expect((await create(valid({ min_stock_qty: 2147483648 }))).json().detail[0]).toMatchObject({ type: 'less_than_equal' });
      expect((await create(valid({ min_stock_qty: '4' }))).json().detail[0]).toMatchObject({ type: 'int_type' });
    });
  });

  describe('update', () => {
    it('diffed; a no-op writes nothing; null clears photo_url and min_stock_qty; null name_en is dropped; is_active toggles', async () => {
      const u = await made({ photo_url: 'https://x.test/a.jpg', min_stock_qty: 5 });
      const diffOf = async () => (await eventsOf(u.id, updatedEvent)).map((e) => (e.payload as { diff: unknown }).diff);

      const noop = await patch(u.id, { weight_grams: '8', margin_value: '10.00', name_en: u.name_en, photo_url: 'https://x.test/a.jpg' });
      expect(noop.statusCode).toBe(200);
      expect(noop.json().updated_at).toBe(u.updated_at);
      expect(await diffOf()).toEqual([]);
      expect((await patch(u.id, {})).json()).toEqual(u);

      const one = await patch(u.id, { margin_value: '12' });
      expect(one.json().margin_value).toBe('12.00');
      expect(await diffOf()).toEqual([{ margin_value: { from: '10.00', to: '12.00' } }]);

      const cleared = await patch(u.id, { photo_url: null, min_stock_qty: null, name_en: null });
      expect(cleared.json()).toMatchObject({ photo_url: null, min_stock_qty: null, name_en: 'Lira' });
      expect((await diffOf())[1]).toEqual({ photo_url: { from: 'https://x.test/a.jpg', to: null }, min_stock_qty: { from: 5, to: null } });

      expect((await patch(u.id, { is_active: false })).json().is_active).toBe(false);
      expect((await patch(u.id, { is_active: true })).json().is_active).toBe(true);
      expect((await diffOf()).slice(2)).toEqual([{ is_active: { from: true, to: false } }, { is_active: { from: false, to: true } }]);
      expect((await patch(u.id, { is_active: null })).json().is_active).toBe(true);
      expect((await diffOf()).length).toBe(4);
    });

    it('min_stock_qty -0 on a row at 0 is a no-op: no write, updated_at and ledger unchanged', async () => {
      const u = await made({ min_stock_qty: 0 });
      const before = await total();
      const res = await h.app.inject({ method: 'PATCH', url: `${base}/${u.id}`, headers: { cookie: admin, 'content-type': 'application/json' }, payload: '{"min_stock_qty": -0}' });
      expect(res.statusCode).toBe(200);
      expect(res.json().updated_at).toBe(u.updated_at);
      expect(await total()).toBe(before);
    });

    it('every writable key reaches its own column', async () => {
      const u = await made({ photo_url: 'https://x.test/a.jpg', min_stock_qty: 5 });
      const body = {
        name_en: 'New en', name_ar: 'New ar', karat: 'K24', weight_grams: '31.103', markup_per_gram: '2.2500', margin_mode: 'PERCENT',
        margin_value: '7.50', min_stock_qty: 9, photo_url: 'https://x.test/b.jpg', is_active: false,
      };
      const res = await patch(u.id, body);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject(body);
      expect(await row(u.id)).toMatchObject({
        nameEn: 'New en', nameAr: 'New ar', karat: 'K24', weightGrams: '31.103', markupPerGram: '2.2500', marginMode: 'PERCENT',
        marginValue: '7.50', minStockQty: 9, photoUrl: 'https://x.test/b.jpg', isActive: false,
      });
      const [e] = await eventsOf(u.id, updatedEvent);
      expect(Object.keys((e?.payload as { diff: object }).diff).sort()).toEqual(Object.keys(body).sort());
    });

    it('unknown and unexposed keys (code, on_hand_qty) are ignored', async () => {
      const u = await made();
      const before = await total();
      const res = await patch(u.id, { code: 'HACKED', on_hand_qty: 99, id: 'x' });
      expect(res.statusCode).toBe(200);
      expect(await row(u.id)).toMatchObject({ code: u.code, onHandQty: 0, id: u.id });
      expect(await total()).toBe(before);
    });

    it("karat K99 → 422 \"Invalid karat 'K99'\", margin_mode FLAT → 422, PATCH of an unknown id → 404; nothing written", async () => {
      const u = await made();
      const before = await total();
      expect((await patch(u.id, { karat: 'K99' })).json()).toEqual({ detail: "Invalid karat 'K99'" });
      expect((await patch(u.id, { margin_mode: 'FLAT' })).json()).toEqual({ detail: "Invalid margin_mode 'FLAT'" });
      const missing = await patch('nope', { name_en: 'x' });
      expect([missing.statusCode, missing.json()]).toEqual([404, { detail: `${noun} not found` }]);
      expect((await patch('nope', {})).statusCode).toBe(404);
      // validation runs before the lookup: an unknown id with a bad karat is a 422 (Python answers 404)
      expect((await patch('nope', { karat: 'K99' })).json()).toEqual({ detail: "Invalid karat 'K99'" });
      expect(await total()).toBe(before);
    });

    it("race: two PATCHes at once chain: the second row's from equals the first row's to", async () => {
      const u = await made();
      const rs = await Promise.all([patch(u.id, { margin_value: '20' }), patch(u.id, { margin_value: '25' })]);
      expect(rs.map((r) => r.statusCode)).toEqual([200, 200]);
      const [first, second] = (await eventsOf(u.id, updatedEvent)).map((e) => (e.payload as { diff: { margin_value: { from: string; to: string } } }).diff.margin_value);
      expect(first?.from).toBe('10.00');
      expect(second?.from).toBe(first?.to);
      expect((await row(u.id))?.marginValue).toBe(second?.to);
    });
  });

  describe('delete', () => {
    it('soft delete: inactive, one ledger row with soft_delete true; again → no second row; 404', async () => {
      const u = await made();
      const stored = await row(u.id);
      const del = await call('DELETE', `${base}/${u.id}`);
      expect([del.statusCode, del.body]).toEqual([204, '']);
      const after = await row(u.id);
      expect(after?.isActive).toBe(false);
      expect(after?.updatedAt).not.toBe(stored?.updatedAt); // moves (ruling 15)
      const events = await eventsOf(u.id, updatedEvent);
      expect(events.map((e) => e.payload)).toEqual([{ diff: { is_active: { from: true, to: false } }, soft_delete: true }]);

      expect((await call('DELETE', `${base}/${u.id}`)).statusCode).toBe(204);
      expect((await eventsOf(u.id, updatedEvent)).length).toBe(1);
      expect((await row(u.id))?.updatedAt).toBe(after?.updatedAt);

      const missing = await call('DELETE', `${base}/nope`);
      expect([missing.statusCode, missing.json()]).toEqual([404, { detail: `${noun} not found` }]);
    });

    it('the row stays (soft only); it is still readable and listed inactive', async () => {
      const u = await made();
      await call('DELETE', `${base}/${u.id}`);
      expect((await call('GET', `${base}/${u.id}`)).json().is_active).toBe(false);
    });
  });

  describe('price', () => {
    const price = async (id: string) => (await call('GET', `${base}/${id}/price`)).json();

    // the type's karat sets the rate, as a product's does (Python priced every unit at 24K: 822.00 and 3172.51)
    it("the K22 lira at 100 → effective '93.20' (91.70 + 1.5), metal '745.60', margin '10.00', final '755.60', rate_source 'live', rate_is_stale false", async () => {
      const u = await made({ markup_per_gram: '1.5', weight_grams: '8' });
      const res = await call('GET', `${base}/${u.id}/price`);
      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json())).toEqual(PRICE_KEYS);
      expect(res.json()).toEqual({
        type_id: u.id, code: u.code, gold_rate_24k: '100.00', effective_rate: '93.20', metal_value: '745.60', margin_amount: '10.00',
        final_price: '755.60', on_hand_qty: 0, rate_source: 'live', rate_is_stale: false,
      });
    });

    it("the K24 bar → '3169.33' (0.999 pure)", async () => {
      const u = await made({ karat: 'K24', weight_grams: '31.103', markup_per_gram: '0', margin_mode: 'PERCENT', margin_value: '2' });
      expect(await price(u.id)).toMatchObject({ effective_rate: '99.90', metal_value: '3107.19', margin_amount: '62.14', final_price: '3169.33' });
    });

    it("half-up ties through the route: K18 0.001 g at 75 - 10 → 0.065 → '0.07' (half-even: '0.06')", async () => {
      const u = await made({ karat: 'K18', weight_grams: '0.001', markup_per_gram: '-10', margin_value: '0' });
      expect(await price(u.id)).toMatchObject({ effective_rate: '65.00', metal_value: '0.07', final_price: '0.07' });
    });

    it('a negative markup lowers the rate', async () => {
      const u = await made({ weight_grams: '2', markup_per_gram: '-3', margin_value: '0' });
      expect(await price(u.id)).toMatchObject({ effective_rate: '88.70', final_price: '177.40' }); // K22: 91.70 - 3
    });

    it("an override shows rate_source 'override'", async () => {
      const u = await made({ markup_per_gram: '0', weight_grams: '1', margin_value: '0' });
      expect((await setOverride('200')).statusCode).toBe(200);
      try {
        expect(await price(u.id)).toMatchObject({ gold_rate_24k: '200.00', final_price: '183.40', rate_source: 'override', rate_is_stale: false });
      } finally {
        expect((await clearOverride()).statusCode).toBe(200);
      }
      expect((await price(u.id)).gold_rate_24k).toBe('100.00');
    });

    it('404 for an unknown id', async () => {
      const res = await call('GET', `${base}/nope/price`);
      expect([res.statusCode, res.json()]).toEqual([404, { detail: `${noun} not found` }]);
    });
  });

  it('the inventory chain verifies', async () => {
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});
