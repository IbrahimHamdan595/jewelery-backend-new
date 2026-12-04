import { asc, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { taxCodes } from '../../../src/db/schema.js';
import { adminCookie, harness, ledgerRows, roleCookie, type Harness } from '../../helpers/app.js';
import { issues } from '../../helpers/gl.js';

const BASE = '/api/accounting/tax';
type M = 'GET' | 'POST' | 'PATCH';

let h: Harness;
let admin: string;
let accountant: string;
const call = (method: M, url: string, payload?: unknown, cookie: string | null = accountant) =>
  h.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = (payload: unknown) => call('POST', '/codes', payload);
const patch = (id: string, payload: unknown) => call('PATCH', `/codes/${id}`, payload);
const row = async (id: string) => (await h.db.select().from(taxCodes).where(eq(taxCodes.id, id)))[0]!;
const all = () => h.db.select().from(taxCodes).orderBy(asc(taxCodes.id));
/** What a refused request must leave alone; the tax routes never write a ledger row. */
const state = async () => ({ codes: await all(), ledger: (await ledgerRows(h.db)).length });
let seq = 0;
const code = () => `T${++seq}-${Math.random().toString(36).slice(2, 7)}`;
const idOf = (res: { json(): unknown }) => (res.json() as { id: string }).id;

beforeAll(async () => {
  h = await harness(); // no chart and no tax codes: the seed test starts from none
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
}, 30_000);
afterAll(() => h.close());

const ROUTES: Array<[M, string]> = [
  ['POST', '/seed-codes'],
  ['GET', '/codes'],
  ['POST', '/codes'],
  ['PATCH', '/codes/x'],
];

describe('access', () => {
  it('no session → 401 on every route', async () => {
    for (const [m, url] of ROUTES) {
      const res = await call(m, url, m === 'GET' ? undefined : { code: code() }, null);
      expect(res.statusCode, `${m} ${url}`).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
  });

  it("cashier and manager → 403 'Accounting access required' on every route; nothing written", async () => {
    const before = await state();
    for (const role of ['CASHIER', 'MANAGER'] as const) {
      const who = await roleCookie(h.app, h.db, role);
      for (const [m, url] of ROUTES) {
        const res = await call(m, url, m === 'GET' ? undefined : { code: code() }, who);
        expect(res.statusCode, `${role} ${m} ${url}`).toBe(403);
        expect(res.json()).toEqual({ detail: 'Accounting access required' });
      }
    }
    expect(await state()).toEqual(before);
  });

  it('a trailing slash → 404 on every route', async () => {
    for (const [m, url] of ROUTES) expect((await call(m, `${url}/`, m === 'GET' ? undefined : {}, admin)).statusCode, `${m} ${url}/`).toBe(404);
  });

  it('a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth', async () => {
    const res = await call('PATCH', `/codes/${'x'.repeat(101)}`, {}, null);
    expect(res.statusCode).toBe(414);
    expect(res.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
  });
});

describe('seed and list', () => {
  it('seed 3 then 0; no ledger row', async () => {
    const ledger = (await ledgerRows(h.db)).length;
    expect((await call('POST', '/seed-codes')).json()).toEqual({ created: 3 });
    expect((await call('POST', '/seed-codes', undefined, admin)).json()).toEqual({ created: 0 });
    expect((await all()).map((c) => [c.code, c.name, c.rate, c.isActive]).sort()).toEqual([
      ['EXEMPT', 'Exempt', '0.00', true],
      ['STANDARD', 'Standard 11%', '11.00', true],
      ['ZERO', 'Zero-rated (exports)', '0.00', true],
    ]);
    expect((await ledgerRows(h.db)).length).toBe(ledger);
  });

  it('list by code: {items: [{id, code, name, rate, is_active}]}, rate at scale 2', async () => {
    await create({ code: 'ZZ-LAST', rate: '7.5' });
    await create({ code: 'AA-FIRST', name: 'First', rate: 3 });
    const res = await call('GET', '/codes');
    expect(res.statusCode).toBe(200);
    const { items } = res.json() as { items: Array<Record<string, unknown>> };
    expect(Object.keys(res.json())).toEqual(['items']);
    expect(items.map((i) => i.code)).toEqual([...items.map((i) => i.code as string)].sort());
    expect(items[0]).toEqual({ id: items[0]!.id, code: 'AA-FIRST', name: 'First', rate: '3.00', is_active: true });
    expect(items.at(-1)).toMatchObject({ code: 'ZZ-LAST', name: 'ZZ-LAST', rate: '7.50' });
    expect(items.find((i) => i.code === 'STANDARD')).toMatchObject({ rate: '11.00' });
    expect((await call('GET', '/codes', undefined, admin)).statusCode).toBe(200);
  });
});

describe('create', () => {
  it("→ {id, code, rate: '5.00'}; name defaults to code; active; no ledger row", async () => {
    const c = code();
    const ledger = (await ledgerRows(h.db)).length;
    const res = await create({ code: c, rate: '5' });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toEqual({ id: out.id, code: c, rate: '5.00' });
    expect(await row(out.id)).toMatchObject({ code: c, name: c, rate: '5.00', isActive: true });
    expect((await ledgerRows(h.db)).length).toBe(ledger);
  });

  it("a given name is stored; a missing rate is '0.00'", async () => {
    const res = await create({ code: code(), name: 'Named' });
    expect(res.json()).toMatchObject({ rate: '0.00' });
    expect(await row(idOf(res))).toMatchObject({ name: 'Named', rate: '0.00' });
  });

  it("duplicate → 409 'Tax code {code} already exists'; nothing changes", async () => {
    const c = code();
    const first = idOf(await create({ code: c, name: 'Original', rate: '1' }));
    const before = await state();
    const res = await create({ code: c, name: 'Other', rate: '2' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: `Tax code ${c} already exists` });
    expect(await state()).toEqual(before);
    expect(await row(first)).toMatchObject({ name: 'Original', rate: '1.00' });
  });

  it("rate 'abc' → 422 decimal_parsing; '150' → less_than_equal {le: 100}; '-1' and '-0.00' → greater_than_equal; '5.555' → decimal_max_places; missing code → 422 missing; nothing written", async () => {
    const before = await state();
    const cases: Array<[unknown, unknown]> = [
      [{ code: code(), rate: 'abc' }, [{ type: 'decimal_parsing', loc: ['body', 'rate'], msg: 'Input should be a valid decimal', input: 'abc' }]],
      [{ code: code(), rate: '150' }, [{ type: 'less_than_equal', loc: ['body', 'rate'], msg: 'Input should be less than or equal to 100', input: '150', ctx: { le: 100 } }]],
      [{ code: code(), rate: '-1' }, [{ type: 'greater_than_equal', loc: ['body', 'rate'], msg: 'Input should be greater than or equal to 0', input: '-1', ctx: { ge: 0 } }]],
      [{ code: code(), rate: '-0.00' }, [{ type: 'greater_than_equal', loc: ['body', 'rate'], msg: 'Input should be greater than or equal to 0', input: '-0.00', ctx: { ge: 0 } }]],
      [{ code: code(), rate: '5.555' }, [{ type: 'decimal_max_places', loc: ['body', 'rate'], msg: 'Decimal input should have no more than 2 decimal places', input: '5.555', ctx: { decimal_places: 2 } }]],
      [{ rate: '5' }, [{ type: 'missing', loc: ['body', 'code'], msg: 'Field required', input: null }]], // the inherited redaction
    ];
    for (const [body, detail] of cases) {
      const res = await create(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(422);
      expect(issues(res), JSON.stringify(body)).toEqual(detail);
    }
    expect(await state()).toEqual(before);
  });

  it("code 'T\\u0000X' → 422 value_error; nothing written", async () => {
    const before = await state();
    const res = await create({ code: 'T\u0000X' });
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toMatchObject([{ type: 'value_error', loc: ['body', 'code'] }]);
    expect(await state()).toEqual(before);
  });

  it('code: 256 characters → 422 string_too_long and nothing is written; 255 four-byte characters are accepted (R3)', async () => {
    const before = await state();
    const long = await create({ code: '😀'.repeat(256) });
    expect(long.statusCode).toBe(422);
    expect(issues(long)).toMatchObject([{ type: 'string_too_long', loc: ['body', 'code'], ctx: { max_length: 255 } }]);
    expect(await state()).toEqual(before);
    const ok = await create({ code: '😀'.repeat(255) });
    expect(ok.statusCode).toBe(200);
    expect((await h.db.select({ n: count() }).from(taxCodes))[0]!.n).toBe(before.codes.length + 1);
  });

  it("name null → 422 string_type; nothing written (Python stores None and answers 500 on NOT NULL)", async () => {
    const before = await state();
    const res = await create({ code: code(), name: null, rate: '5' });
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([{ type: 'string_type', loc: ['body', 'name'], msg: 'Input should be a valid string', input: null }]);
    expect(await state()).toEqual(before);
  });
});

describe('update', () => {
  const fresh = async (over: Record<string, unknown> = {}) => idOf(await create({ code: code(), name: 'Original', rate: '5.00', ...over }));

  it("update rate and is_active → {id, code, rate, is_active}; is_active 'false' → 422 bool_type", async () => {
    const id = await fresh();
    const c = (await row(id)).code;
    const res = await patch(id, { rate: '6.5', is_active: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id, code: c, rate: '6.50', is_active: false });
    const bad = await patch(id, { is_active: 'false' });
    expect(bad.statusCode).toBe(422);
    expect(issues(bad)).toEqual([{ type: 'bool_type', loc: ['body', 'is_active'], msg: 'Input should be a valid boolean', input: 'false' }]);
    expect(await row(id)).toMatchObject({ rate: '6.50', isActive: false });
  });

  it('every writable key reaches its own column (all different, R14); no ledger row', async () => {
    const id = await fresh();
    const before = await row(id);
    const ledger = (await ledgerRows(h.db)).length;
    const res = await patch(id, { rate: '6.25', name: 'Renamed', is_active: false });
    expect(res.json()).toEqual({ id, code: before.code, rate: '6.25', is_active: false });
    expect(await row(id)).toEqual({ ...before, rate: '6.25', name: 'Renamed', isActive: false });
    expect((await ledgerRows(h.db)).length).toBe(ledger);
  });

  it('null fields change nothing, from non-default values (R12, R14)', async () => {
    const id = await fresh({ name: 'Keep me', rate: '7.50' });
    expect((await patch(id, { is_active: false })).statusCode).toBe(200); // off the default, so a null written as true or false shows
    const before = await row(id);
    expect(before).toMatchObject({ name: 'Keep me', rate: '7.50', isActive: false });
    const res = await patch(id, { rate: null, name: null, is_active: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id, code: before.code, rate: '7.50', is_active: false });
    expect(await row(id)).toEqual(before);
  });

  it('an empty body reads the row (R13): 200 unchanged, and 404 for an unknown id', async () => {
    const id = await fresh();
    const before = await row(id);
    const res = await patch(id, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id, code: before.code, rate: '5.00', is_active: true });
    expect(await row(id)).toEqual(before);
    const none = await patch('nope', {});
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ detail: 'Tax code not found' });
  });

  it("unknown → 404 'Tax code not found'; nothing changes", async () => {
    const before = await state();
    const res = await patch('nope', { rate: '1', name: 'x', is_active: false });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Tax code not found' });
    expect(await state()).toEqual(before);
  });

  it('an unknown id with a bad rate → 422, not 404: the body is read first (Python looks the row up first and answers 404)', async () => {
    const before = await state();
    const res = await patch('nope', { rate: '150' });
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toMatchObject([{ type: 'less_than_equal', loc: ['body', 'rate'] }]);
    expect(await state()).toEqual(before);
  });

  it("rate '150' → 422 less_than_equal; name 'a\\u0000b' → 422; nothing changes", async () => {
    const id = await fresh();
    const before = await row(id);
    const high = await patch(id, { rate: '150' });
    expect(issues(high)).toMatchObject([{ type: 'less_than_equal', loc: ['body', 'rate'], ctx: { le: 100 } }]);
    expect((await patch(id, { name: 'a\u0000b' })).statusCode).toBe(422);
    expect(await row(id)).toEqual(before);
  });
});
