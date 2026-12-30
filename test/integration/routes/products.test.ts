import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { manualAdjustments, products } from '../../../src/db/schema.js';
import { adminCookie, cashierCookie, harness, ledgerRows, roleCookie, type Harness } from '../../helpers/app.js';
import { addCategory, addProduct, addReference, type ReferenceKind } from '../../helpers/catalog.js';

let h: Harness;
let admin: string;
let cashier: string;

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
});
afterAll(() => h.close());

type M = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const send = (app: Harness['app'], method: M, url: string, payload?: unknown, cookie: string | null = admin) =>
  app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const call = (method: M, url: string, payload?: unknown, cookie: string | null = admin) => send(h.app, method, url, payload, cookie);
const create = (payload: unknown) => call('POST', '/api/products', payload);
const patch = (id: string, payload: unknown) => call('PATCH', `/api/products/${id}`, payload);
const row = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0];
const total = async () => (await ledgerRows(h.db)).length;
const productCount = async () => (await h.db.select().from(products)).length;
const eventsOf = async (id: string, type?: string) => (await ledgerRows(h.db, type)).filter((r) => r.refId === id);
let seq = 0;
const uniq = () => `u${++seq}-${Math.random().toString(36).slice(2, 8)}`;

const KEYS = [
  'id', 'code', 'name_en', 'name_ar', 'category', 'category_id', 'karat', 'weight_grams', 'margin_percent', 'making_charge', 'photos',
  'is_active', 'on_hand_qty', 'min_stock_qty', 'is_used', 'cost_basis_usd', 'status', 'source_ref_type', 'source_ref_id',
  'stone_value_usd', 'stone_cost_usd', 'stone_carats', 'stone_count', 'stone_cert', 'stone_note', 'created_at', 'updated_at',
];
const valid = (over: Record<string, unknown> = {}) => ({
  name_en: 'Ring',
  category: 'Rings',
  karat: 'K21',
  weight_grams: '4.800',
  margin_percent: '18',
  making_charge: '5',
  ...over,
});

describe('access', () => {
  it('no session → 401', async () => {
    for (const [m, url] of [['GET', '/api/products'], ['GET', '/api/products/x'], ['POST', '/api/products'], ['PATCH', '/api/products/x'], ['PATCH', '/api/products/x/status'], ['DELETE', '/api/products/x']] as Array<[M, string]>) {
      expect((await call(m, url, m === 'POST' || m === 'PATCH' ? {} : undefined, null)).statusCode).toBe(401);
    }
  });

  it('a cashier reads the list and one product; POST, PATCH, status and DELETE as a cashier → 403, nothing written', async () => {
    const p = await addProduct(h.db);
    const before = await total();
    expect((await call('GET', '/api/products', undefined, cashier)).statusCode).toBe(200);
    expect((await call('GET', `/api/products/${p.id}`, undefined, cashier)).statusCode).toBe(200);
    for (const [m, url, body] of [
      ['POST', '/api/products', valid()],
      ['PATCH', `/api/products/${p.id}`, { name_en: 'x' }],
      ['PATCH', `/api/products/${p.id}/status`, undefined],
      ['DELETE', `/api/products/${p.id}`, undefined],
      ['DELETE', `/api/products/${p.id}?hard=true`, undefined],
    ] as Array<[M, string, unknown]>) {
      const res = await call(m, url, body, cashier);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
    expect(await total()).toBe(before);
    expect(await row(p.id)).toMatchObject({ isActive: true, nameEn: p.nameEn });
  });

  it('/api/products/ → 404 for GET and POST', async () => {
    expect((await call('GET', '/api/products/')).statusCode).toBe(404);
    expect((await call('POST', '/api/products/', valid())).statusCode).toBe(404);
  });
});

describe('NUL', () => {
  it('in :id, in a query string and in a body field → 422 value_error, nothing written', async () => {
    const before = await total();
    const n = await productCount();
    for (const [m, url] of [['GET', '/api/products/a%00b'], ['PATCH', '/api/products/a%00b'], ['PATCH', '/api/products/a%00b/status'], ['DELETE', '/api/products/a%00b']] as Array<[M, string]>) {
      const res = await call(m, url, m === 'PATCH' && !url.endsWith('status') ? {} : undefined);
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
    }
    for (const q of ['search', 'category', 'category_id', 'karat', 'status']) {
      const res = await call('GET', `/api/products?${q}=a%00b`);
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['query', q] });
    }
    for (const key of ['name_en', 'name_ar', 'category', 'category_id', 'karat', 'stone_cert', 'stone_note']) {
      const res = await create(valid({ [key]: 'a\u0000b' }));
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', key] });
    }
    const p = await addProduct(h.db);
    expect((await patch(p.id, { name_en: 'a\u0000b' })).statusCode).toBe(422);
    expect(await productCount()).toBe(n + 1);
    expect(await total()).toBe(before);
  });

  it('control characters and surrounding spaces in a photo url → 422, nothing written (create and PATCH)', async () => {
    const p = await addProduct(h.db);
    const before = await total();
    const n = await productCount();
    for (const url of ['https://x.test/a\u0000b', '\u0000https://x.test/a.jpg', ' https://x.test/a.jpg', 'https://x.test/a.jpg ', 'https://x.test/a\tb', 'https://x.test/a\nb', 'https://x.test/a\u007fb']) {
      for (const res of [await create(valid({ photos: [{ url }] })), await patch(p.id, { photos: [{ url }] })]) {
        expect(res.statusCode).toBe(422);
        expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', 'photos', 0, 'url'] });
      }
    }
    expect(await productCount()).toBe(n);
    expect((await row(p.id))?.photos).toEqual([]);
    expect(await total()).toBe(before);
  });
});

describe('list', () => {
  it('newest first, id breaks ties; page 2 of size 2; total counts every filtered row', async () => {
    const t = uniq();
    const a = await addProduct(h.db, { id: `${t}-a`, category: t, createdAt: '2026-01-01T00:00:00Z' });
    const b = await addProduct(h.db, { id: `${t}-b`, category: t, createdAt: '2026-01-01T00:00:00Z' });
    const c = await addProduct(h.db, { id: `${t}-c`, category: t, createdAt: '2026-03-01T00:00:00Z' });
    await addProduct(h.db, { category: `${t}-other` });
    const res = await call('GET', `/api/products?category=${t}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['items', 'total', 'page', 'page_size']);
    expect(body.items.map((i: { id: string }) => i.id)).toEqual([c.id, b.id, a.id]);
    expect(Object.keys(body.items[0])).toEqual([...KEYS, 'held_qty']);
    expect([body.total, body.page, body.page_size]).toEqual([3, 1, 20]);
    const p2 = (await call('GET', `/api/products?category=${t}&page=2&page_size=2`)).json();
    expect(p2.items.map((i: { id: string }) => i.id)).toEqual([a.id]);
    expect([p2.total, p2.page, p2.page_size]).toEqual([3, 2, 2]);
  });

  it('a page past the end is empty with the true total', async () => {
    const t = uniq();
    await addProduct(h.db, { category: t });
    for (const page of ['9', '99999999999999999999']) {
      const body = (await call('GET', `/api/products?category=${t}&page=${page}`)).json();
      expect(body.items).toEqual([]);
      expect(body.total).toBe(1);
    }
  });

  it('search matches name or code, any case', async () => {
    const t = uniq();
    const byName = await addProduct(h.db, { category: t, nameEn: `Sapphire ${t}`, code: `X-${uniq()}` });
    const byCode = await addProduct(h.db, { category: t, nameEn: 'Plain', code: `Zq-${t}` });
    await addProduct(h.db, { category: t, nameEn: 'Other' });
    const ids = async (s: string) => ((await call('GET', `/api/products?category=${t}&search=${encodeURIComponent(s)}`)).json().items as Array<{ id: string }>).map((i) => i.id).sort();
    expect(await ids('SAPPHIRE')).toEqual([byName.id]);
    expect(await ids(`zQ-${t}`.toUpperCase())).toEqual([byCode.id]);
    expect(await ids(t)).toEqual([byName.id, byCode.id].sort());
  });

  it("'%', '_' and '\\' are literal", async () => {
    const t = uniq();
    const pct = await addProduct(h.db, { category: t, nameEn: 'a%b' });
    const und = await addProduct(h.db, { category: t, nameEn: 'a_b' });
    const bs = await addProduct(h.db, { category: t, nameEn: 'a\\b' });
    await addProduct(h.db, { category: t, nameEn: 'axb' });
    const ids = async (s: string) => ((await call('GET', `/api/products?category=${t}&search=${encodeURIComponent(s)}`)).json().items as Array<{ id: string }>).map((i) => i.id);
    expect(await ids('%')).toEqual([pct.id]);
    expect(await ids('_')).toEqual([und.id]);
    expect(await ids('\\')).toEqual([bs.id]);
    expect(await ids('a_b')).toEqual([und.id]);
  });

  it('filters: category, category_id, karat, status active and inactive; an unknown status is ignored', async () => {
    const t = uniq();
    const cat = await addCategory(h.db);
    const a = await addProduct(h.db, { category: t, karat: 'K21', categoryId: cat.id });
    const b = await addProduct(h.db, { category: t, karat: 'K24', isActive: false });
    const ids = async (q: string) => ((await call('GET', `/api/products?${q}`)).json().items as Array<{ id: string }>).map((i) => i.id).sort();
    expect(await ids(`category=${t}`)).toEqual([a.id, b.id].sort());
    expect(await ids(`category_id=${cat.id}`)).toEqual([a.id]);
    expect(await ids(`category=${t}&karat=K24`)).toEqual([b.id]);
    expect(await ids(`category=${t}&status=active`)).toEqual([a.id]);
    expect(await ids(`category=${t}&status=inactive`)).toEqual([b.id]);
    expect(await ids(`category=${t}&status=bogus`)).toEqual([a.id, b.id].sort());
    expect(await ids('category_id=no-such')).toEqual([]);
  });

  it('karat=K99 → 422 "Invalid karat \'K99\'"', async () => {
    const res = await call('GET', '/api/products?karat=K99');
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "Invalid karat 'K99'" });
  });

  it("page_size 101 and page 0 → 422 with Pydantic's texts", async () => {
    expect((await call('GET', '/api/products?page_size=101')).json().detail).toEqual([
      { type: 'less_than_equal', loc: ['query', 'page_size'], msg: 'Input should be less than or equal to 100', input: '101', ctx: { le: 100 } },
    ]);
    expect((await call('GET', '/api/products?page=0')).json().detail).toEqual([
      { type: 'greater_than_equal', loc: ['query', 'page'], msg: 'Input should be greater than or equal to 1', input: '0', ctx: { ge: 1 } },
    ]);
  });
});

describe('create', () => {
  it('201 with FN-21K-0001, AVAILABLE, is_used false, source_ref null; PRODUCT_CREATED {code, name_en, karat, on_hand_qty: 4}', async () => {
    const res = await create(valid({ on_hand_qty: 4 }));
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(KEYS);
    expect(body).toMatchObject({
      code: 'FN-21K-0001', status: 'AVAILABLE', is_used: false, source_ref_type: null, source_ref_id: null, cost_basis_usd: null,
      is_active: true, on_hand_qty: 4, min_stock_qty: null, category_id: null, name_ar: '', photos: [],
      weight_grams: '4.800', margin_percent: '18.00', making_charge: '5.00',
    });
    expect(body.created_at).toMatch(/Z$/);
    const [ev] = await eventsOf(body.id, INVENTORY_EVENT.PRODUCT_CREATED);
    expect(ev).toMatchObject({ refType: 'product', payload: { code: 'FN-21K-0001', name_en: 'Ring', karat: 'K21', on_hand_qty: 4 } });
  });

  it('on_hand_qty 0 → SOLD', async () => {
    const res = await create(valid({ on_hand_qty: 0 }));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'SOLD', on_hand_qty: 0 });
    expect((await create(valid())).json()).toMatchObject({ status: 'AVAILABLE', on_hand_qty: 1 });
  });

  it("the new-product form's shape → 201", async () => {
    const res = await create({
      name_en: 'Form ring', name_ar: 'خاتم', category: 'Rings', category_id: '', karat: 'K18', weight_grams: 3.5, margin_percent: 20, making_charge: 12.5,
      photos: [], has_stones: true, on_hand_qty: 2, min_stock_qty: 1, stone_value_usd: 100, stone_cost_usd: 60.5, stone_carats: 0.5, stone_count: 3, stone_cert: null, stone_note: '',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      category_id: null, weight_grams: '3.500', margin_percent: '20.00', making_charge: '12.50', stone_value_usd: '100.00', stone_cost_usd: '60.50', stone_carats: '0.500',
      stone_count: 3, stone_cert: null, stone_note: '', min_stock_qty: 1,
    });
    expect(res.json()).not.toHaveProperty('has_stones');
  });

  it('stones persist; without stones every stone field is null', async () => {
    const withStones = await create(valid({ stone_value_usd: '250.00', stone_cost_usd: '150.00', stone_carats: '1.250', stone_count: 2, stone_cert: 'GIA-1', stone_note: 'VS1' }));
    expect(withStones.json()).toMatchObject({ stone_value_usd: '250.00', stone_cost_usd: '150.00', stone_carats: '1.250', stone_count: 2, stone_cert: 'GIA-1', stone_note: 'VS1' });
    expect(await row(withStones.json().id)).toMatchObject({ stoneValueUsd: '250.00', stoneCarats: '1.250', stoneCount: 2, stoneCert: 'GIA-1' });
    const plain = (await create(valid())).json();
    for (const k of ['stone_value_usd', 'stone_cost_usd', 'stone_carats', 'stone_count', 'stone_cert', 'stone_note']) expect(plain[k]).toBeNull();
  });

  it('category_id persists', async () => {
    const cat = await addCategory(h.db);
    const res = await create(valid({ category_id: cat.id }));
    expect(res.statusCode).toBe(201);
    expect(res.json().category_id).toBe(cat.id);
    expect((await row(res.json().id))?.categoryId).toBe(cat.id);
  });

  it("an unknown category_id → 422 'Category not found'; no product, no ledger row", async () => {
    const n = await productCount();
    const before = await total();
    const res = await create(valid({ category_id: 'no-such-category' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Category not found' });
    expect(await productCount()).toBe(n);
    expect(await total()).toBe(before);
  });

  it('unknown keys are stripped: status, code, is_used, cost_basis_usd, source_ref_*', async () => {
    const res = await create(valid({ status: 'SOLD', code: 'HACK-1', is_used: true, cost_basis_usd: '5.00', source_ref_type: 'x', source_ref_id: 'y', is_active: false }));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'AVAILABLE', is_used: false, cost_basis_usd: null, source_ref_type: null, source_ref_id: null, is_active: true });
    expect(res.json().code).toMatch(/^FN-21K-\d{4}$/);
  });

  it('photos keep url, isHero and order; unknown keys inside a photo are dropped', async () => {
    const res = await create(valid({ photos: [{ url: 'https://x.test/a.jpg', isHero: true, order: 0, extra: 'x' }, { url: 'http://x.test/b.jpg' }] }));
    expect(res.statusCode).toBe(201);
    expect(res.json().photos).toEqual([{ url: 'https://x.test/a.jpg', isHero: true, order: 0 }, { url: 'http://x.test/b.jpg' }]);
  });

  it('missing required fields → 422 missing in the schema order', async () => {
    const res = await create({});
    expect(res.statusCode).toBe(422);
    expect(res.json().detail.map((d: { loc: unknown[]; type: string }) => [d.loc[1], d.type])).toEqual([
      ['name_en', 'missing'], ['category', 'missing'], ['karat', 'missing'], ['weight_grams', 'missing'], ['margin_percent', 'missing'], ['making_charge', 'missing'],
    ]);
  });
});

describe('I4 limits', () => {
  const dp = (n: number) => ({ type: 'decimal_max_places', msg: `Decimal input should have no more than ${n} decimal places`, ctx: { decimal_places: n } });
  const whole = (n: number) => ({ type: 'decimal_whole_digits', msg: `Decimal input should have no more than ${n} digits before the decimal point`, ctx: { whole_digits: n } });
  const ge = (n: number) => ({ type: 'greater_than_equal', msg: `Input should be greater than or equal to ${n}`, ctx: { ge: n } });
  const gt = (n: number) => ({ type: 'greater_than', msg: `Input should be greater than ${n}`, ctx: { gt: n } });
  const le = (n: number) => ({ type: 'less_than_equal', msg: `Input should be less than or equal to ${n}`, ctx: { le: n } });
  const int = { type: 'int_type', msg: 'Input should be a valid integer' };
  const frac = { type: 'int_from_float', msg: 'Input should be a valid integer, got a number with a fractional part' };
  const scheme = { type: 'url_scheme', msg: "URL scheme should be 'http' or 'https'", ctx: { expected_schemes: "'http' or 'https'" } };

  const cases: Array<[string, unknown[], unknown, Record<string, unknown>]> = [
    ['weight_grams', ['body', 'weight_grams'], -5, gt(0)],
    ['weight_grams', ['body', 'weight_grams'], 0, gt(0)],
    ['weight_grams', ['body', 'weight_grams'], '1.2345', dp(3)],
    ['weight_grams', ['body', 'weight_grams'], '10000000', whole(7)],
    ['margin_percent', ['body', 'margin_percent'], -1, ge(0)],
    ['margin_percent', ['body', 'margin_percent'], '1000', whole(3)],
    ['making_charge', ['body', 'making_charge'], -1, ge(0)],
    ['on_hand_qty', ['body', 'on_hand_qty'], -1, ge(0)],
    ['on_hand_qty', ['body', 'on_hand_qty'], 1.5, frac],
    ['on_hand_qty', ['body', 'on_hand_qty'], '4', int],
    ['on_hand_qty', ['body', 'on_hand_qty'], 2147483648, le(2147483647)],
    ['min_stock_qty', ['body', 'min_stock_qty'], -1, ge(0)],
    ['stone_value_usd', ['body', 'stone_value_usd'], -1, ge(0)],
    ['stone_carats', ['body', 'stone_carats'], '0.0001', dp(3)],
    ['stone_count', ['body', 'stone_count'], -1, ge(0)],
  ];
  it.each(cases)('%s = %j → 422', async (key, loc, input, want) => {
    const before = await total();
    const n = await productCount();
    const res = await create(valid({ [key]: input }));
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toEqual([{ loc, input, ...want }]);
    expect(await productCount()).toBe(n);
    expect(await total()).toBe(before);
  });

  it('photos: a javascript: url → url_scheme; a fractional order → int_from_float', async () => {
    const before = await total();
    const n = await productCount();
    const a = await create(valid({ photos: [{ url: 'javascript:alert(1)' }] }));
    expect(a.statusCode).toBe(422);
    expect(a.json().detail).toEqual([{ loc: ['body', 'photos', 0, 'url'], input: 'javascript:alert(1)', ...scheme }]);
    const b = await create(valid({ photos: [{ url: 'https://x.test/a.jpg', order: 1.5 }] }));
    expect(b.json().detail).toEqual([{ loc: ['body', 'photos', 0, 'order'], input: 1.5, ...frac }]);
    const long = await create(valid({ photos: [{ url: `https://x.test/${'a'.repeat(2048)}` }] }));
    expect(long.json().detail[0]).toMatchObject({ type: 'string_too_long', ctx: { max_length: 2048 } });
    const bad = await create(valid({ photos: [{ url: 'not a url' }] }));
    expect(bad.json().detail[0]).toMatchObject({ type: 'url_parsing', loc: ['body', 'photos', 0, 'url'] });
    expect((await create(valid({ photos: [{ url: 'https://x.test/a.jpg', order: -1 }] }))).statusCode).toBe(422);
    expect((await create(valid({ photos: [{ url: 'https://x.test/a.jpg', order: 1e300 }] }))).statusCode).toBe(422);
    expect(await productCount()).toBe(n);
    expect(await total()).toBe(before);
  });

  it("karat 'K99' → 422 \"Invalid karat 'K99'\" (string detail), nothing written", async () => {
    const before = await total();
    const n = await productCount();
    const res = await create(valid({ karat: 'K99' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "Invalid karat 'K99'" });
    expect(await productCount()).toBe(n);
    expect(await total()).toBe(before);
  });

  it('the same limits hold on PATCH, with the exact bodies', async () => {
    const p = await addProduct(h.db);
    const before = await total();
    const patchCases: Array<[string, unknown, Record<string, unknown>]> = [
      ['weight_grams', 0, gt(0)],
      ['margin_percent', -1, ge(0)],
      ['making_charge', '1.234', dp(2)],
      ['min_stock_qty', -1, ge(0)],
      ['stone_carats', '1000000', whole(5)],
      ['stone_count', 1.5, frac],
    ];
    for (const [k, v, want] of patchCases) {
      const res = await patch(p.id, { [k]: v });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toEqual([{ loc: ['body', k], input: v, ...want }]);
    }
    expect(await row(p.id)).toEqual(p);
    expect(await total()).toBe(before);
  });

  it.each(['name_en', 'name_ar', 'category', 'category_id'])('%s: 255 characters pass, 256 → string_too_long {max_length: 255}, on create and PATCH', async (k) => {
    const cat255 = k === 'category_id' ? 'c'.repeat(255) : 'é'.repeat(255);
    const n = await productCount();
    const before = await total();
    const p = await addProduct(h.db);
    for (const res of [await create(valid({ [k]: 'x'.repeat(256) })), await patch(p.id, { [k]: 'x'.repeat(256) })]) {
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toEqual([
        { type: 'string_too_long', loc: ['body', k], msg: 'String should have at most 255 characters', input: 'x'.repeat(256), ctx: { max_length: 255 } },
      ]);
    }
    expect(await productCount()).toBe(n + 1);
    expect(await total()).toBe(before);
    if (k !== 'category_id') {
      expect((await create(valid({ [k]: cat255 }))).statusCode).toBe(201);
      expect((await patch(p.id, { [k]: cat255 })).statusCode).toBe(200);
    }
  });

  it('strict booleans: is_active and isHero as text → 422 bool_type, nothing written', async () => {
    const p = await addProduct(h.db);
    const before = await total();
    const a = await patch(p.id, { is_active: 'true' });
    expect(a.statusCode).toBe(422);
    expect(a.json().detail).toEqual([{ type: 'bool_type', loc: ['body', 'is_active'], msg: 'Input should be a valid boolean', input: 'true' }]);
    const b = await create(valid({ photos: [{ url: 'https://x.test/a.jpg', isHero: 'yes' }] }));
    expect(b.json().detail).toEqual([{ type: 'bool_type', loc: ['body', 'photos', 0, 'isHero'], msg: 'Input should be a valid boolean', input: 'yes' }]);
    expect((await patch(p.id, { photos: [{ url: 'https://x.test/a.jpg', isHero: 1 }] })).statusCode).toBe(422);
    expect(await row(p.id)).toEqual(p);
    expect(await total()).toBe(before);
  });
});

describe('ten concurrent creates', () => {
  let h2: Harness;
  beforeAll(async () => {
    h2 = await harness();
  });
  afterAll(() => h2.close());

  it('10 concurrent creates of one karat → FN-18K-0001…0010, all 201, chain intact', async () => {
    const cookie = await adminCookie(h2.app);
    const rs = await Promise.all(Array.from({ length: 10 }, () => send(h2.app, 'POST', '/api/products', valid({ karat: 'K18' }), cookie)));
    expect(rs.map((r) => r.statusCode)).toEqual(Array(10).fill(201));
    expect(rs.map((r) => r.json().code).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `FN-18K-${String(i + 1).padStart(4, '0')}`));
    expect((await verifyInventoryChain(h2.db)).ok).toBe(true);
    expect((await ledgerRows(h2.db, INVENTORY_EVENT.PRODUCT_CREATED)).length).toBe(10);
  });
});

describe('detail', () => {
  it("GET one product with every key; unknown → 404 'Product not found'", async () => {
    const p = await addProduct(h.db);
    const res = await call('GET', `/api/products/${p.id}`);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual([...KEYS, 'held_qty']);
    const miss = await call('GET', '/api/products/no-such');
    expect([miss.statusCode, miss.json()]).toEqual([404, { detail: 'Product not found' }]);
  });
});

describe('update', () => {
  it("the edit form's whole-form save", async () => {
    const cat = await addCategory(h.db);
    const p = await addProduct(h.db, { categoryId: cat.id, marginPercent: '18.00', weightGrams: '4.800', onHandQty: 7, minStockQty: null });
    const got = (await call('GET', `/api/products/${p.id}`)).json();
    const before = await total();
    const res = await patch(p.id, {
      ...got, margin_percent: 20, has_stones: false, stone_value_usd: null, stone_cost_usd: null, stone_carats: null, stone_count: null, stone_cert: null, stone_note: null,
      on_hand_qty: 99, weight_grams: null, category_id: cat.id,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ on_hand_qty: 7, weight_grams: '4.800', margin_percent: '20.00', category_id: cat.id });
    expect((await row(p.id))?.onHandQty).toBe(7);
    const evs = await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED);
    expect(evs).toHaveLength(1);
    expect(evs[0]?.payload).toEqual({ diff: { margin_percent: { from: '18.00', to: '20.00' } } });
    expect(evs[0]?.refType).toBe('product');
    expect(await total()).toBe(before + 1);
  });

  it('every writable key reaches its own column', async () => {
    const cat = await addCategory(h.db);
    const p = await addProduct(h.db);
    const photos = [{ url: 'https://x.test/p.jpg', isHero: true, order: 2 }];
    const res = await patch(p.id, {
      name_en: 'N-en', name_ar: 'N-ar', category: 'Cat-x', category_id: cat.id, karat: 'K24', weight_grams: '7.250', margin_percent: '12.50', making_charge: '33.30', photos,
      is_active: false, min_stock_qty: 6, stone_value_usd: '111.10', stone_cost_usd: '222.20', stone_carats: '3.330', stone_count: 9, stone_cert: 'CERT', stone_note: 'NOTE',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      name_en: 'N-en', name_ar: 'N-ar', category: 'Cat-x', category_id: cat.id, karat: 'K24', weight_grams: '7.250', margin_percent: '12.50', making_charge: '33.30', photos,
      is_active: false, min_stock_qty: 6, stone_value_usd: '111.10', stone_cost_usd: '222.20', stone_carats: '3.330', stone_count: 9, stone_cert: 'CERT', stone_note: 'NOTE',
    });
    expect(await row(p.id)).toMatchObject({
      nameEn: 'N-en', nameAr: 'N-ar', category: 'Cat-x', categoryId: cat.id, karat: 'K24', weightGrams: '7.250', marginPercent: '12.50', makingCharge: '33.30', photos,
      isActive: false, minStockQty: 6, stoneValueUsd: '111.10', stoneCostUsd: '222.20', stoneCarats: '3.330', stoneCount: 9, stoneCert: 'CERT', stoneNote: 'NOTE', onHandQty: p.onHandQty,
    });
    const diff = ((await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED))[0]!.payload as { diff: Record<string, unknown> }).diff;
    expect(Object.keys(diff).sort()).toEqual(
      ['name_en', 'name_ar', 'category', 'category_id', 'karat', 'weight_grams', 'margin_percent', 'making_charge', 'photos', 'is_active', 'min_stock_qty', 'stone_value_usd', 'stone_cost_usd', 'stone_carats', 'stone_count', 'stone_cert', 'stone_note'].sort(),
    );
  });

  it('same values in another notation → no ledger row, updated_at unchanged', async () => {
    const p = await addProduct(h.db, { weightGrams: '1.000', marginPercent: '18.00', makingCharge: '0.00', stoneValueUsd: '5.00' });
    const before = await total();
    const res = await patch(p.id, { weight_grams: 1, margin_percent: '18.0', making_charge: 0, stone_value_usd: '5', photos: [], name_en: p.nameEn });
    expect(res.statusCode).toBe(200);
    expect(await total()).toBe(before);
    expect((await row(p.id))?.updatedAt).toBe(p.updatedAt);
    expect(res.json().updated_at).toBeDefined();
  });

  it('on_hand_qty alone → 200 and no write (I2)', async () => {
    const p = await addProduct(h.db, { onHandQty: 3 });
    const before = await total();
    const res = await patch(p.id, { on_hand_qty: 50 });
    expect(res.statusCode).toBe(200);
    expect(res.json().on_hand_qty).toBe(3);
    expect(await total()).toBe(before);
    expect((await row(p.id))).toMatchObject({ onHandQty: 3, updatedAt: p.updatedAt });
  });

  it('null clears category_id, min_stock_qty, stone_value_usd and the other nullable fields', async () => {
    const cat = await addCategory(h.db);
    const p = await addProduct(h.db, {
      categoryId: cat.id, minStockQty: 3, stoneValueUsd: '10.00', stoneCostUsd: '5.00', stoneCarats: '1.000', stoneCount: 2, stoneCert: 'C', stoneNote: 'N',
    });
    const none = { category_id: null, min_stock_qty: null, stone_value_usd: null, stone_cost_usd: null, stone_carats: null, stone_count: null, stone_cert: null, stone_note: null };
    const res = await patch(p.id, none);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject(none);
    expect(await row(p.id)).toMatchObject({ categoryId: null, minStockQty: null, stoneValueUsd: null, stoneCostUsd: null, stoneCarats: null, stoneCount: null, stoneCert: null, stoneNote: null });
    const [ev] = await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED);
    expect(ev?.payload).toMatchObject({ diff: { category_id: { from: cat.id, to: null }, min_stock_qty: { from: 3, to: null }, stone_value_usd: { from: '10.00', to: null } } });
  });

  it("category_id '' clears like null", async () => {
    const cat = await addCategory(h.db);
    const p = await addProduct(h.db, { categoryId: cat.id });
    expect((await patch(p.id, { category_id: '' })).json().category_id).toBeNull();
  });

  it("an unknown category_id → 422 'Category not found', nothing written", async () => {
    const p = await addProduct(h.db);
    const before = await total();
    const res = await patch(p.id, { category_id: 'no-such-category', name_en: 'changed' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Category not found' }]);
    expect((await row(p.id))?.nameEn).toBe(p.nameEn);
    expect(await total()).toBe(before);
  });

  it('null for NOT NULL fields is dropped', async () => {
    const p = await addProduct(h.db);
    const res = await patch(p.id, { name_en: null, name_ar: 'ar-only', category: null, karat: null, weight_grams: null, margin_percent: null, making_charge: null, photos: null, is_active: null });
    expect(res.statusCode).toBe(200);
    expect(await row(p.id)).toMatchObject({
      nameEn: p.nameEn, nameAr: 'ar-only', category: p.category, karat: p.karat, weightGrams: p.weightGrams, marginPercent: p.marginPercent, makingCharge: p.makingCharge, photos: [], isActive: true,
    });
    expect((await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED))[0]?.payload).toEqual({ diff: { name_ar: { from: '', to: 'ar-only' } } });
  });

  it("a karat change keeps the code; karat 'K99' → 422", async () => {
    const p = await addProduct(h.db, { karat: 'K18' });
    const res = await patch(p.id, { karat: 'K21' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ karat: 'K21', code: p.code });
    const bad = await patch(p.id, { karat: 'K99' });
    expect([bad.statusCode, bad.json()]).toEqual([422, { detail: "Invalid karat 'K99'" }]);
    expect((await row(p.id))?.karat).toBe('K21');
  });

  it('a photos change is diffed as whole arrays', async () => {
    const p = await addProduct(h.db);
    const one = [{ url: 'https://x.test/a.jpg', isHero: true }];
    expect((await patch(p.id, { photos: one })).json().photos).toEqual(one);
    const two = [{ url: 'https://x.test/a.jpg', isHero: true }, { url: 'https://x.test/b.jpg', order: 1, extra: 'dropped' }];
    expect((await patch(p.id, { photos: two })).json().photos).toEqual([one[0], { url: 'https://x.test/b.jpg', order: 1 }]);
    const evs = await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED);
    expect(evs.map((e) => e.payload)).toEqual([
      { diff: { photos: { from: [], to: one } } },
      { diff: { photos: { from: one, to: [one[0], { url: 'https://x.test/b.jpg', order: 1 }] } } },
    ]);
    const before = await total();
    await patch(p.id, { photos: [{ isHero: true, url: 'https://x.test/a.jpg' }, { order: 1, url: 'https://x.test/b.jpg' }] });
    expect(await total()).toBe(before);
  });

  it('mass assignment: code, status, is_used, cost_basis_usd, source_ref_*, id, created_at are not written', async () => {
    const p = await addProduct(h.db);
    const before = await total();
    const res = await patch(p.id, {
      code: 'HACK-1', status: 'SOLD', is_used: true, cost_basis_usd: '9.99', source_ref_type: 'x', source_ref_id: 'y', id: 'other-id', created_at: '2000-01-01T00:00:00Z', updated_at: '2000-01-01T00:00:00Z',
    });
    expect(res.statusCode).toBe(200);
    expect(await row(p.id)).toEqual(p);
    expect(await total()).toBe(before);
    expect((await patch(p.id, { name_en: 'Renamed', code: 'HACK-2', status: 'SOLD' })).statusCode).toBe(200);
    expect(await row(p.id)).toMatchObject({ code: p.code, status: 'AVAILABLE', isUsed: false, costBasisUsd: null, sourceRefType: null, id: p.id, createdAt: p.createdAt, nameEn: 'Renamed' });
  });

  it('an empty body is a read: 200 for a product, 404 for none', async () => {
    const p = await addProduct(h.db);
    const before = await total();
    expect((await patch(p.id, {})).json().id).toBe(p.id);
    expect(await total()).toBe(before);
    expect((await patch('no-such', {})).statusCode).toBe(404);
  });

  it("404 'Product not found'", async () => {
    const res = await patch('no-such', { name_en: 'x' });
    expect([res.statusCode, res.json()]).toEqual([404, { detail: 'Product not found' }]);
    // validation runs before the lookup: an unknown id with a bad karat is a 422 (Python answers 404)
    const bad = await patch('no-such', { karat: 'K99' });
    expect([bad.statusCode, bad.json()]).toEqual([422, { detail: "Invalid karat 'K99'" }]);
  });

  it("race: two PATCHes at once → the second row's from equals the first row's to; the chain verifies", async () => {
    const p = await addProduct(h.db, { marginPercent: '18.00' });
    const rs = await Promise.all([patch(p.id, { margin_percent: '20' }), patch(p.id, { margin_percent: '25' })]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200]);
    const [first, second] = (await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED)).map((e) => (e.payload as { diff: { margin_percent: { from: string; to: string } } }).diff.margin_percent);
    expect(first?.from).toBe('18.00');
    expect(second?.from).toBe(first?.to);
    expect(['20.00', '25.00']).toContain(second?.to);
    expect((await row(p.id))?.marginPercent).toBe(second?.to);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});

describe('status', () => {
  const toggle = (id: string) => call('PATCH', `/api/products/${id}/status`);

  it('toggle flips is_active, moves updated_at, writes PRODUCT_UPDATED {diff: {is_active: {from: true, to: false}}} (I11)', async () => {
    const p = await addProduct(h.db);
    const res = await toggle(p.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().is_active).toBe(false);
    expect(Object.keys(res.json())).toEqual(KEYS);
    expect(new Date((await row(p.id))!.updatedAt).getTime()).toBeGreaterThan(new Date(p.updatedAt).getTime());
    const [ev] = await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED);
    expect(ev).toMatchObject({ refType: 'product', payload: { diff: { is_active: { from: true, to: false } } } });
    expect((await toggle(p.id)).json().is_active).toBe(true);
    expect((await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED))[1]?.payload).toEqual({ diff: { is_active: { from: false, to: true } } });
  });

  it("404 'Product not found'", async () => {
    const res = await toggle('no-such');
    expect([res.statusCode, res.json()]).toEqual([404, { detail: 'Product not found' }]);
  });

  it('works with the frontend headers and no body', async () => {
    const p = await addProduct(h.db);
    const res = await h.app.inject({ method: 'PATCH', url: `/api/products/${p.id}/status`, headers: { cookie: admin, 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);
  });

  it('race: two toggles at once end where they started, with two rows whose from/to chain', async () => {
    const p = await addProduct(h.db);
    const rs = await Promise.all([toggle(p.id), toggle(p.id)]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200]);
    expect((await row(p.id))?.isActive).toBe(true);
    const diffs = (await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_UPDATED)).map((e) => (e.payload as { diff: { is_active: object } }).diff.is_active);
    expect(diffs).toEqual([{ from: true, to: false }, { from: false, to: true }]);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});

describe('delete', () => {
  const del = (id: string, hard = false) => call('DELETE', `/api/products/${id}${hard ? '?hard=true' : ''}`);

  it('soft: inactive, updated_at moves, one PRODUCT_DELETED {soft_delete: true}; again → 204, no second row, updated_at still', async () => {
    const p = await addProduct(h.db);
    const res = await del(p.id);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const after = await row(p.id);
    expect(after?.isActive).toBe(false);
    expect(new Date(after!.updatedAt).getTime()).toBeGreaterThan(new Date(p.updatedAt).getTime());
    const evs = await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_DELETED);
    expect(evs).toHaveLength(1);
    expect(evs[0]?.payload).toEqual({ soft_delete: true });
    expect(evs[0]?.refType).toBe('product');
    expect((await del(p.id)).statusCode).toBe(204);
    expect(await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_DELETED)).toHaveLength(1);
    expect((await row(p.id))?.updatedAt).toBe(after?.updatedAt);
  });

  it("soft-deleting a product that was already inactive writes nothing", async () => {
    const p = await addProduct(h.db, { isActive: false });
    expect((await del(p.id)).statusCode).toBe(204);
    expect(await eventsOf(p.id)).toHaveLength(0);
  });

  it("hard, unreferenced → 204, gone, PRODUCT_HARD_DELETED with weight_grams '4.800'", async () => {
    const cat = await addCategory(h.db);
    const p = await addProduct(h.db, { weightGrams: '4.800', categoryId: cat.id, karat: 'K21', category: 'Rings' });
    const res = await del(p.id, true);
    expect(res.statusCode).toBe(204);
    expect(await row(p.id)).toBeUndefined();
    const [ev] = await eventsOf(p.id, INVENTORY_EVENT.PRODUCT_HARD_DELETED);
    expect(ev?.refType).toBe('product');
    expect(ev?.payload).toEqual({ code: p.code, name_en: p.nameEn, karat: 'K21', weight_grams: '4.800', category: 'Rings', category_id: cat.id });
  });

  describe.each(['order', 'buyback', 'purchase', 'melt-lot', 'adjustment'] as ReferenceKind[])('hard refused for a %s reference', (kind) => {
    it('→ 409 with Python\'s text; the product and its ledger history stay', async () => {
      const made = (await create(valid())).json();
      await addReference(h.db, made.id, kind);
      const before = await total();
      const res = await del(made.id, true);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ detail: 'Cannot permanently delete: this product has sales/buyback/purchase history. Deactivate it instead.' });
      expect(await row(made.id)).toBeDefined();
      expect(await eventsOf(made.id, INVENTORY_EVENT.PRODUCT_CREATED)).toHaveLength(1);
      expect(await eventsOf(made.id, INVENTORY_EVENT.PRODUCT_HARD_DELETED)).toHaveLength(0);
      expect(await total()).toBe(before);
      if (kind === 'adjustment') expect(await h.db.select().from(manualAdjustments).where(eq(manualAdjustments.targetId, made.id))).toHaveLength(1);
      expect((await del(made.id)).statusCode).toBe(204);
    });
  });

  it('a foreign key the guard does not know about → 409, nothing deleted, no ledger row (23503 backstop)', async () => {
    const p = await addProduct(h.db);
    await h.db.execute(sql`CREATE TABLE scratch_product_ref (product_id varchar REFERENCES products(id))`);
    try {
      await h.db.execute(sql`INSERT INTO scratch_product_ref VALUES (${p.id})`);
      const res = await del(p.id, true);
      expect(res.statusCode).toBe(409);
      expect(res.json().detail).toMatch(/^Cannot permanently delete/);
      expect(await row(p.id)).toBeDefined();
      expect(await eventsOf(p.id)).toHaveLength(0);
    } finally {
      await h.db.execute(sql`DROP TABLE scratch_product_ref`);
    }
  });

  it('404 soft and hard', async () => {
    for (const hard of [false, true]) {
      const res = await del('no-such', hard);
      expect([res.statusCode, res.json()]).toEqual([404, { detail: 'Product not found' }]);
    }
  });

  it('hard=maybe → 422 bool_parsing', async () => {
    const p = await addProduct(h.db);
    const res = await call('DELETE', `/api/products/${p.id}?hard=maybe`);
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'bool_parsing', loc: ['query', 'hard'] });
    expect(await row(p.id)).toBeDefined();
  });
});

describe('ledger', () => {
  it('the ledger order is CREATED, UPDATED, DELETED and the chain verifies', async () => {
    const made = (await create(valid({ karat: 'K22' }))).json();
    await patch(made.id, { name_en: 'Renamed' });
    await call('DELETE', `/api/products/${made.id}`);
    expect((await eventsOf(made.id)).map((e) => e.eventType)).toEqual(['PRODUCT_CREATED', 'PRODUCT_UPDATED', 'PRODUCT_DELETED']);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});

describe('cost is for the office, not the counter', () => {
  it.each(['CASHIER', 'SALES'] as const)('%s reads every key but sees no cost_basis_usd, stone_cost_usd or margin_percent', async (role) => {
    const cookie = await roleCookie(h.app, h.db, role);
    const p = await addProduct(h.db, { costBasisUsd: '700.00', stoneCostUsd: '150.00', marginPercent: '18.00' });
    const read = (await call('GET', `/api/products/${p.id}`, undefined, cookie)).json();
    expect(Object.keys(read)).toEqual([...KEYS, 'held_qty']);
    const listed = (await call('GET', '/api/products?page_size=100', undefined, cookie)).json().items.find((i: { id: string }) => i.id === p.id);
    for (const got of [read, listed]) expect(got).toMatchObject({ cost_basis_usd: null, stone_cost_usd: null, margin_percent: null });
  });

  it.each(['ADMIN', 'ACCOUNTANT'] as const)('%s sees all three', async (role) => {
    const cookie = await roleCookie(h.app, h.db, role);
    const p = await addProduct(h.db, { costBasisUsd: '700.00', stoneCostUsd: '150.00', marginPercent: '18.00' });
    const read = (await call('GET', `/api/products/${p.id}`, undefined, cookie)).json();
    const listed = (await call('GET', '/api/products?page_size=100', undefined, cookie)).json().items.find((i: { id: string }) => i.id === p.id);
    for (const got of [read, listed]) expect(got).toMatchObject({ cost_basis_usd: '700.00', stone_cost_usd: '150.00', margin_percent: '18.00' });
  });
});
