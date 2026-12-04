import { count, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { glAccounts, users } from '../../../src/db/schema.js';
import { adminCookie, harness, ledgerRows, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, systemAccountId, untilWaiting } from '../../helpers/gl.js';

let h: Harness;
let admin: string;
let accountant: string;
let cashier: string;
let manager: string;
let adminId: string;
let accountantId: string;

const KEYS = ['currency', 'denomination', 'id', 'is_active', 'name', 'normal_balance', 'parent_id', 'system_key', 'type', 'code'].sort();
type M = 'GET' | 'POST' | 'PATCH';
const call = (method: M, url: string, payload?: unknown, cookie: string | null = accountant) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = (payload: unknown, cookie: string | null = accountant) => call('POST', '/api/accounting/accounts', payload, cookie);
const patch = (id: string, payload: unknown, cookie: string | null = accountant) => call('PATCH', `/api/accounting/accounts/${id}`, payload, cookie);
const row = async (id: string) => (await h.db.select().from(glAccounts).where(eq(glAccounts.id, id)))[0]!;
const total = async () => (await h.db.select({ n: count() }).from(glAccounts))[0]!.n;
const ledgerCount = async () => (await ledgerRows(h.db)).length;
let seq = 0;
const code = () => `T${++seq}-${Math.random().toString(36).slice(2, 7)}`;
const base = () => ({ code: code(), name: 'Test account', type: 'ASSET', normal_balance: 'DEBIT' });
const idOf = (res: { json(): unknown }) => (res.json() as { id: string }).id;

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  cashier = await roleCookie(h.app, h.db, 'CASHIER');
  manager = await roleCookie(h.app, h.db, 'MANAGER');
  adminId = (await h.db.select().from(users).where(eq(users.role, 'ADMIN')))[0]!.id;
  accountantId = (await h.db.select().from(users).where(eq(users.role, 'ACCOUNTANT')))[0]!.id;
}, 30_000);
afterAll(() => h.close());

describe('access', () => {
  it('no session → 401 on every route', async () => {
    const acc = await systemAccountId(h.db, 'CASH');
    for (const [m, url] of [['GET', '/accounts'], ['POST', '/accounts'], ['PATCH', `/accounts/${acc}`], ['POST', '/seed-coa']] as Array<[M, string]>) {
      const res = await call(m, `/api/accounting${url}`, m === 'GET' ? undefined : {}, null);
      expect(res.statusCode, `${m} ${url}`).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
  });

  it("cashier and manager → 403 'Accounting access required' on the account routes, nothing written", async () => {
    const acc = await systemAccountId(h.db, 'CASH');
    const before = [await total(), await ledgerCount()];
    for (const who of [cashier, manager]) {
      for (const [m, url] of [['GET', '/accounts'], ['POST', '/accounts'], ['PATCH', `/accounts/${acc}`]] as Array<[M, string]>) {
        const res = await call(m, `/api/accounting${url}`, m === 'GET' ? undefined : { ...base(), is_active: false }, who);
        expect(res.statusCode, `${m} ${url}`).toBe(403);
        expect(res.json()).toEqual({ detail: 'Accounting access required' });
      }
    }
    expect([await total(), await ledgerCount()]).toEqual(before);
    expect((await row(acc)).isActive).toBe(true);
  });

  it("seed-coa: accountant, cashier and manager → 403 'Admin access required'", async () => {
    for (const who of [accountant, cashier, manager]) {
      const res = await call('POST', '/api/accounting/seed-coa', undefined, who);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
  });

  it('a trailing slash → 404 on every route', async () => {
    for (const [m, url] of [['GET', '/accounts/'], ['POST', '/accounts/'], ['PATCH', '/accounts/x/'], ['POST', '/seed-coa/']] as Array<[M, string]>) {
      expect((await call(m, `/api/accounting${url}`, m === 'GET' ? undefined : {}, admin)).statusCode, `${m} ${url}`).toBe(404);
    }
  });
});

describe('list', () => {
  it('is ordered by code and has the AccountOut keys only', async () => {
    const res = await call('GET', '/api/accounting/accounts');
    expect(res.statusCode).toBe(200);
    const { items } = res.json() as { items: Array<Record<string, unknown>> };
    expect(Object.keys(res.json())).toEqual(['items']);
    expect(items.length).toBeGreaterThanOrEqual(67);
    expect(items.map((i) => i.code)).toEqual([...items.map((i) => i.code as string)].sort());
    for (const i of items) expect(Object.keys(i).sort()).toEqual(KEYS);
    expect(items[0]).toMatchObject({ code: '101301', name: 'Subscribed Capital', system_key: 'CAPITAL', type: 'EQUITY', normal_balance: 'CREDIT', currency: 'USD', denomination: 'MONEY', parent_id: null, is_active: true });
  });

  it('an admin lists too', async () => {
    expect((await call('GET', '/api/accounting/accounts', undefined, admin)).statusCode).toBe(200);
  });
});

describe('create', () => {
  it('defaults MONEY/USD/active; GL_ACCOUNT_CREATED {code, name}, actor and reference pinned', async () => {
    const body = base();
    const before = await ledgerCount();
    const res = await create(body);
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toEqual({ id: out.id, code: body.code, name: 'Test account', type: 'ASSET', denomination: 'MONEY', normal_balance: 'DEBIT', parent_id: null, currency: 'USD', system_key: null, is_active: true });
    expect(await row(out.id)).toMatchObject({ code: body.code, systemKey: null, isActive: true });
    expect(await ledgerCount()).toBe(before + 1);
    const ev = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ACCOUNT_CREATED)).at(-1)!;
    expect(ev).toMatchObject({ actorUserId: accountantId, refType: 'gl_account', refId: out.id, payload: { code: body.code, name: 'Test account' } });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('every field reaches its own column (all different)', async () => {
    const parent = await systemAccountId(h.db, 'AP');
    const body = { code: code(), name: 'Metal debt', type: 'LIABILITY', denomination: 'DUAL', normal_balance: 'CREDIT', parent_id: parent, currency: 'LBP' };
    const res = await create(body, admin);
    expect(res.json()).toMatchObject({ ...body, system_key: null, is_active: true });
    expect(await row(idOf(res))).toMatchObject({ code: body.code, name: 'Metal debt', type: 'LIABILITY', denomination: 'DUAL', normalBalance: 'CREDIT', parentId: parent, currency: 'LBP' });
    expect((await ledgerRows(h.db, INVENTORY_EVENT.GL_ACCOUNT_CREATED)).at(-1)!.actorUserId).toBe(adminId);
  });

  it('currency null stays null; a null parent_id is no parent', async () => {
    const res = await create({ ...base(), currency: null, parent_id: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ currency: null, parent_id: null });
    expect((await row(idOf(res))).currency).toBeNull();
  });

  it('a duplicate code → 409, one row, no ledger row', async () => {
    const body = base();
    expect((await create(body)).statusCode).toBe(200);
    const [rows, events] = [await total(), await ledgerCount()];
    const dup = await create({ ...body, name: 'Other' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toEqual({ detail: `Account code ${body.code} already exists` });
    expect(await total()).toBe(rows);
    expect(await ledgerCount()).toBe(events);
  });

  it('a seeded code (530001) → 409', async () => {
    const res = await create({ ...base(), code: '530001' });
    expect(res.statusCode).toBe(409);
  });

  it('two creates of one code at once: one 200, one 409, one row', async () => {
    const body = base();
    const rs = await Promise.all([create(body), create({ ...body, name: 'B' })]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await h.db.select({ n: count() }).from(glAccounts).where(eq(glAccounts.code, body.code)))[0]!.n).toBe(1);
  });

  it("type 'ASSETS' → 422 enum with the five values", async () => {
    const before = await total();
    const res = await create({ ...base(), type: 'ASSETS' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toEqual([
      {
        type: 'enum',
        loc: ['body', 'type'],
        msg: "Input should be 'ASSET', 'LIABILITY', 'EQUITY', 'INCOME' or 'EXPENSE'",
        input: 'ASSETS',
        ctx: { expected: "'ASSET', 'LIABILITY', 'EQUITY', 'INCOME' or 'EXPENSE'" },
      },
    ]);
    expect(await total()).toBe(before);
  });

  it('a bad denomination and normal_balance → 422 enum', async () => {
    const d = await create({ ...base(), denomination: 'GOLD' });
    expect(d.json().detail[0]).toMatchObject({ type: 'enum', loc: ['body', 'denomination'], msg: "Input should be 'MONEY', 'METAL' or 'DUAL'" });
    const n = await create({ ...base(), normal_balance: 'UP' });
    expect(n.json().detail[0]).toMatchObject({ type: 'enum', loc: ['body', 'normal_balance'], msg: "Input should be 'DEBIT' or 'CREDIT'" });
  });

  it('a non-string type, normal_balance or denomination (null, 5) → 422 enum, nothing written (Python: string_type)', async () => {
    const before = await total();
    for (const [f, v] of [['type', null], ['type', 5], ['normal_balance', null], ['denomination', null]] as const) {
      const res = await create({ ...base(), [f]: v });
      expect(res.statusCode, `${f} ${v}`).toBe(422);
      expect(res.json().detail, `${f} ${v}`).toEqual([expect.objectContaining({ type: 'enum', loc: ['body', f], input: v })]);
    }
    expect(await total()).toBe(before);
  });

  it('missing code, name, type and normal_balance → 422 missing', async () => {
    const res = await create({});
    expect(res.statusCode).toBe(422);
    expect(res.json().detail.map((d: { loc: string[]; type: string }) => [d.loc[1], d.type])).toEqual([['code', 'missing'], ['name', 'missing'], ['type', 'missing'], ['normal_balance', 'missing']]);
  });

  it('unknown parent → 422 and nothing written', async () => {
    const [rows, events] = [await total(), await ledgerCount()];
    const res = await create({ ...base(), parent_id: 'nope' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Unknown parent account nope' });
    expect([await total(), await ledgerCount()]).toEqual([rows, events]);
  });

  it("parent_id '' → 422 'Unknown parent account ', nothing written", async () => {
    const [rows, events] = [await total(), await ledgerCount()];
    const res = await create({ ...base(), parent_id: '' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Unknown parent account ' });
    expect([await total(), await ledgerCount()]).toEqual([rows, events]);
  });

  it('NUL in name, code, parent_id and currency → 422 value_error, nothing written', async () => {
    const before = [await total(), await ledgerCount()];
    for (const f of ['name', 'code', 'parent_id', 'currency']) {
      const res = await create({ ...base(), [f]: 'a\u0000b' });
      expect(res.statusCode, f).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', f] });
    }
    expect([await total(), await ledgerCount()]).toEqual(before);
  });

  it('code: 256 characters → 422 string_too_long and nothing is written; 255 four-byte characters are accepted', async () => {
    const before = [await total(), await ledgerCount()];
    const long = await create({ ...base(), code: '😀'.repeat(256) });
    expect(long.statusCode).toBe(422);
    expect(long.json().detail[0]).toMatchObject({ type: 'string_too_long', loc: ['body', 'code'], ctx: { max_length: 255 } });
    expect([await total(), await ledgerCount()]).toEqual(before);
    const ok = await create({ ...base(), code: '😀'.repeat(255) });
    expect(ok.statusCode).toBe(200);
    expect(await total()).toBe(before[0]! + 1);
  });
});

describe('update', () => {
  const fresh = async () => idOf(await create(base()));

  it('rename → diff {name}, actor and reference pinned, one ledger row', async () => {
    const id = await fresh();
    const before = await ledgerCount();
    const res = await patch(id, { name: 'Renamed' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, name: 'Renamed' });
    expect(await ledgerCount()).toBe(before + 1);
    const ev = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ACCOUNT_UPDATED)).at(-1)!;
    expect(ev).toMatchObject({ actorUserId: accountantId, refType: 'gl_account', refId: id });
    expect(ev.payload).toEqual({ code: (await row(id)).code, diff: { name: { from: 'Test account', to: 'Renamed' } } });
  });

  it('every writable key reaches its own column (all different)', async () => {
    const id = await fresh();
    const parent = await systemAccountId(h.db, 'BANK');
    const res = await patch(id, { name: 'Everything', parent_id: parent, is_active: false });
    expect(res.json()).toMatchObject({ name: 'Everything', parent_id: parent, is_active: false });
    expect(await row(id)).toMatchObject({ name: 'Everything', parentId: parent, isActive: false });
    const ev = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ACCOUNT_UPDATED)).at(-1)!;
    expect(ev.payload).toMatchObject({ diff: { name: { from: 'Test account', to: 'Everything' }, parent_id: { from: null, to: parent }, is_active: { from: true, to: false } } });
  });

  it('one real change with the other two fields null leaves those two as they were (null means unchanged, never a write)', async () => {
    const parent = await systemAccountId(h.db, 'AR');
    const id = idOf(await create({ ...base(), name: 'Keep me', parent_id: parent }));
    expect((await patch(id, { name: 'Renamed', parent_id: null, is_active: null })).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ name: 'Renamed', parentId: parent, isActive: true });
    expect((await patch(id, { name: null, parent_id: null, is_active: false })).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ name: 'Renamed', parentId: parent, isActive: false });
    const other = await systemAccountId(h.db, 'BANK');
    expect((await patch(id, { name: null, parent_id: other, is_active: null })).statusCode).toBe(200);
    expect(await row(id)).toMatchObject({ name: 'Renamed', parentId: other, isActive: false });
  });

  it('null fields change nothing and write no row, from non-null values', async () => {
    const id = idOf(await create({ ...base(), name: 'Keep me', parent_id: await systemAccountId(h.db, 'AR') }));
    const before = await row(id);
    expect(before.parentId).not.toBeNull();
    const events = await ledgerCount();
    const res = await patch(id, { name: null, parent_id: null, is_active: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Keep me', parent_id: before.parentId, is_active: true });
    expect(await row(id)).toEqual(before);
    expect(await ledgerCount()).toBe(events);
  });

  it('an empty body and a same-value body change nothing and write no row', async () => {
    const id = await fresh();
    const before = await row(id);
    const events = await ledgerCount();
    expect((await patch(id, {})).statusCode).toBe(200);
    expect((await patch(id, { name: before.name, is_active: true, parent_id: null })).statusCode).toBe(200);
    expect(await row(id)).toEqual(before);
    expect(await ledgerCount()).toBe(events);
  });

  it('is_active takes only a JSON boolean; "false" → 422 bool_type and nothing changes', async () => {
    const id = await fresh();
    const res = await patch(id, { is_active: 'false' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ loc: ['body', 'is_active'], type: 'bool_type' });
    expect((await row(id)).isActive).toBe(true);
  });

  it('an unknown parent → 422 and nothing changes', async () => {
    const id = await fresh();
    const events = await ledgerCount();
    const res = await patch(id, { name: 'X', parent_id: 'nope' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Unknown parent account nope' });
    expect((await row(id)).name).toBe('Test account');
    expect(await ledgerCount()).toBe(events);
  });

  it("parent_id '' → 422 and nothing changes", async () => {
    const id = await fresh();
    const [before, events] = [await row(id), await ledgerCount()];
    const res = await patch(id, { parent_id: '' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Unknown parent account ' });
    expect(await row(id)).toEqual(before);
    expect(await ledgerCount()).toBe(events);
  });

  it('a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth', async () => {
    const res = await call('PATCH', `/api/accounting/accounts/${'x'.repeat(101)}`, {}, null);
    expect(res.statusCode).toBe(414);
    expect(res.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
  });

  it("an accountant deactivating CASH → 403; an admin → 200 and diff {is_active: {from: true, to: false}}", async () => {
    const cash = await systemAccountId(h.db, 'CASH');
    const events = await ledgerCount();
    const no = await patch(cash, { is_active: false });
    expect(no.statusCode).toBe(403);
    expect(no.json()).toEqual({ detail: 'Only ADMIN may deactivate a system account' });
    expect((await row(cash)).isActive).toBe(true);
    expect(await ledgerCount()).toBe(events);
    const yes = await patch(cash, { is_active: false }, admin);
    expect(yes.statusCode).toBe(200);
    expect(yes.json()).toMatchObject({ system_key: 'CASH', is_active: false });
    const ev = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ACCOUNT_UPDATED)).at(-1)!;
    expect(ev).toMatchObject({ actorUserId: adminId, refId: cash, payload: { code: '530001', diff: { is_active: { from: true, to: false } } } });
    expect(Object.keys((ev.payload as { diff: object }).diff)).toEqual(['is_active']);
    // an accountant may rename and re-activate a system account; only deactivating is reserved
    expect((await patch(cash, { is_active: true })).statusCode).toBe(200);
    expect((await patch(cash, { name: 'Cash (USD)' })).statusCode).toBe(200);
  });

  it('an accountant may deactivate a custom account', async () => {
    const id = await fresh();
    expect((await patch(id, { is_active: false })).statusCode).toBe(200);
    expect((await row(id)).isActive).toBe(false);
  });

  it("unknown id → 404 'Account not found'; a NUL in :id → 422", async () => {
    const res = await patch(newId(), { name: 'x' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Account not found' });
    const nul = await patch('a%00b', { name: 'x' });
    expect(nul.statusCode).toBe(422);
    expect(nul.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
  });

  it('locks the row FOR NO KEY UPDATE: a held NO KEY UPDATE blocks the PATCH, a held KEY SHARE (a child insert) does not', async () => {
    const id = await fresh();
    const hold = async (mode: 'no key update' | 'key share') => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const ready = new Promise<void>((r) => (locked = r));
      const done = h.db.transaction(async (tx) => {
        await tx.select().from(glAccounts).where(eq(glAccounts.id, id)).for(mode);
        locked();
        await gate;
      });
      await ready;
      return { release, done };
    };

    const share = await hold('key share');
    expect((await patch(id, { name: 'not blocked' })).statusCode).toBe(200);
    share.release();
    await share.done;

    const nku = await hold('no key update');
    let finished = false;
    // a no-change PATCH has no UPDATE of its own to wait on: only the explicit row lock can block it
    const blocked = patch(id, { name: (await row(id)).name }).then((r) => ((finished = true), r));
    const probe = new pg.Client({ connectionString: h.url });
    await probe.connect();
    try {
      await untilWaiting(probe, 'gl_accounts', 1);
    } finally {
      await probe.end();
    }
    expect(finished).toBe(false);
    nku.release();
    await nku.done;
    expect((await blocked).statusCode).toBe(200);
  });
});

describe('seed-coa', () => {
  it('as admin → {created: 0} on the seeded harness, nothing written', async () => {
    const [rows, events] = [await total(), await ledgerCount()];
    const res = await call('POST', '/api/accounting/seed-coa', undefined, admin);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ created: 0 });
    expect([await total(), await ledgerCount()]).toEqual([rows, events]);
  });

  it('as admin → {created: 67} on a bare harness(), then 0; no ledger row', async () => {
    const bare = await harness();
    try {
      const cookie = await adminCookie(bare.app);
      const post = () => bare.app.inject({ method: 'POST', url: '/api/accounting/seed-coa', headers: { cookie } });
      expect((await post()).json()).toEqual({ created: 67 });
      expect((await post()).json()).toEqual({ created: 0 });
      expect((await bare.db.select({ n: count() }).from(glAccounts))[0]!.n).toBe(67);
      expect(await ledgerRows(bare.db, INVENTORY_EVENT.GL_ACCOUNT_CREATED)).toHaveLength(0);
    } finally {
      await bare.close();
    }
  }, 30_000);

  it('a custom account on a system code → 409 naming the key', async () => {
    const bare = await harness();
    try {
      await bare.db.insert(glAccounts).values({ id: newId(), code: '530001', name: 'Mine', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', isActive: true });
      const res = await bare.app.inject({ method: 'POST', url: '/api/accounting/seed-coa', headers: { cookie: await adminCookie(bare.app) } });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ detail: 'The chart seed cannot add CASH: account code 530001 is already used by another account.' });
      expect((await bare.db.select({ n: count() }).from(glAccounts))[0]!.n).toBe(1);
    } finally {
      await bare.close();
    }
  }, 30_000);
});
