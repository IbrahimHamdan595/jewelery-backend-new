import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { categories, users } from '../../../src/db/schema.js';
import { addUser, adminCookie, harness, ledgerRows, login, sessionOf, type Harness } from '../../helpers/app.js';
import { addCategory, addProduct } from '../../helpers/catalog.js';

let h: Harness;
let admin: string;
let cashier: string;
let adminId: string;
const PW = 'Cashier-Pass-1';
const KEYS = ['id', 'name_en', 'name_ar', 'slug', 'is_active', 'created_at'];

beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: PW });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', PW));
  adminId = (await h.db.select().from(users).where(eq(users.role, 'ADMIN')))[0]!.id;
});
afterAll(() => h.close());

type M = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const call = (method: M, url: string, payload?: unknown, cookie: string | null = admin) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = (payload: unknown) => call('POST', '/api/categories', payload);
const row = async (id: string) => (await h.db.select().from(categories).where(eq(categories.id, id)))[0];
const count = async (type: string) => (await ledgerRows(h.db, type)).length;
const last = async (type: string) => (await ledgerRows(h.db, type)).at(-1)!;
const total = async () => (await ledgerRows(h.db)).length;
let seq = 0;
const uniq = () => `u${++seq}-${Math.random().toString(36).slice(2, 8)}`;

describe('access', () => {
  it('no session → 401', async () => {
    for (const m of ['GET', 'POST', 'PATCH', 'DELETE'] as M[]) {
      expect((await call(m, m === 'GET' || m === 'POST' ? '/api/categories' : '/api/categories/x', m === 'POST' || m === 'PATCH' ? {} : undefined, null)).statusCode).toBe(401);
    }
  });

  it('a cashier lists; POST, PATCH and DELETE as a cashier → 403, nothing written', async () => {
    const c = await addCategory(h.db);
    const before = await total();
    expect((await call('GET', '/api/categories', undefined, cashier)).statusCode).toBe(200);
    for (const [m, url] of [['POST', '/api/categories'], ['PATCH', `/api/categories/${c.id}`], ['DELETE', `/api/categories/${c.id}`]] as Array<[M, string]>) {
      const res = await call(m, url, m === 'DELETE' ? undefined : { name_en: uniq() }, cashier);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
    expect(await total()).toBe(before);
    expect((await row(c.id))?.isActive).toBe(true);
  });

  it('/api/categories/ → 404', async () => {
    expect((await call('GET', '/api/categories/')).statusCode).toBe(404);
    expect((await call('POST', '/api/categories/', { name_en: 'x' })).statusCode).toBe(404);
  });
});

describe('NUL', () => {
  it('in :id, in a query string and in a body field → 422 value_error, nothing written', async () => {
    const before = await total();
    const inId = await call('PATCH', '/api/categories/a%00b', { name_en: 'x' });
    expect(inId.statusCode).toBe(422);
    expect(inId.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
    expect((await call('DELETE', '/api/categories/a%00b')).statusCode).toBe(422);
    expect((await call('GET', '/api/categories?include_inactive=a%00b')).statusCode).toBe(422);
    const inBody = await create({ name_en: 'a\u0000b' });
    expect(inBody.statusCode).toBe(422);
    expect(inBody.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', 'name_en'] });
    expect((await create({ name_en: uniq(), slug: 'a\u0000b' })).statusCode).toBe(422);
    expect(await total()).toBe(before);
  });
});

describe('list', () => {
  it('active only, by name_en', async () => {
    const t = uniq();
    await addCategory(h.db, { nameEn: `${t}-b`, slug: `${t}-b` });
    await addCategory(h.db, { nameEn: `${t}-a`, slug: `${t}-a` });
    await addCategory(h.db, { nameEn: `${t}-c`, slug: `${t}-c`, isActive: false });
    const list = ((await call('GET', '/api/categories')).json() as Array<Record<string, unknown>>).filter((c) => String(c.name_en).startsWith(t));
    expect(list.map((c) => c.name_en)).toEqual([`${t}-a`, `${t}-b`]);
    expect(Object.keys(list[0]!)).toEqual(KEYS);
  });

  it('include_inactive=true lists all', async () => {
    const t = uniq();
    await addCategory(h.db, { nameEn: `${t}-x`, slug: `${t}-x`, isActive: false });
    const list = (await call('GET', '/api/categories?include_inactive=true')).json() as Array<{ name_en: string }>;
    expect(list.map((c) => c.name_en)).toContain(`${t}-x`);
  });

  it('include_inactive=maybe → 422 bool_parsing', async () => {
    const res = await call('GET', '/api/categories?include_inactive=maybe');
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'bool_parsing', loc: ['query', 'include_inactive'] });
  });
});

describe('length limit', () => {
  it.each(['name_en', 'name_ar', 'slug'])('%s: 255 characters pass, 256 → string_too_long {max_length: 255}, on create and PATCH, nothing written', async (k) => {
    const c = await addCategory(h.db);
    const before = await total();
    const long = 'x'.repeat(256);
    const base = { name_en: uniq(), slug: uniq() };
    for (const res of [await create({ ...base, [k]: long }), await call('PATCH', `/api/categories/${c.id}`, { [k]: long })]) {
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toEqual([
        { type: 'string_too_long', loc: ['body', k], msg: 'String should have at most 255 characters', input: long, ctx: { max_length: 255 } },
      ]);
    }
    expect(await total()).toBe(before);
    expect(await row(c.id)).toEqual(c);
    const ok = `${uniq()}${'y'.repeat(200)}`.slice(0, 255).padEnd(255, 'z');
    expect((await create({ ...base, [k]: ok })).statusCode).toBe(201);
  });
});

describe('create', () => {
  it("201; slug 'Gold Rings!' → 'gold-rings'; CATEGORY_CREATED {name_en, slug}", async () => {
    const res = await create({ name_en: 'Gold Rings X', name_ar: 'خواتم', slug: 'Gold Rings!' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(KEYS);
    expect(body).toMatchObject({ name_en: 'Gold Rings X', name_ar: 'خواتم', slug: 'gold-rings', is_active: true });
    const ev = await last(INVENTORY_EVENT.CATEGORY_CREATED);
    expect(ev).toMatchObject({ refType: 'category', refId: body.id, actorUserId: adminId, payload: { name_en: 'Gold Rings X', slug: 'gold-rings' } });
  });

  it("blank or omitted slug comes from name_en: 'Ear Rings & Studs' → 'ear-rings-studs'", async () => {
    const a = await create({ name_en: 'Ear Rings & Studs', slug: '' });
    expect(a.statusCode).toBe(201);
    expect(a.json().slug).toBe('ear-rings-studs');
    const b = await create({ name_en: 'Bangles & Bands' });
    expect(b.json()).toMatchObject({ slug: 'bangles-bands', name_ar: '' });
  });

  it("a taken slug → 409 'Category slug already exists'", async () => {
    const c = await addCategory(h.db);
    const res = await create({ name_en: uniq(), slug: c.slug });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Category slug already exists' });
  });

  it("a taken name → 409 'Category name already exists'", async () => {
    const c = await addCategory(h.db);
    const before = await count(INVENTORY_EVENT.CATEGORY_CREATED);
    const res = await create({ name_en: c.nameEn, slug: uniq() });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Category name already exists' });
    expect(await count(INVENTORY_EVENT.CATEGORY_CREATED)).toBe(before);
  });

  it('name_en missing → 422 missing, input null', async () => {
    const res = await create({ slug: 'x' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'missing', loc: ['body', 'name_en'], input: null });
  });

  it('race: two creates with one slug at once → one 201, one 409, never 500', async () => {
    const slug = uniq();
    const rs = await Promise.all([create({ name_en: uniq(), slug }), create({ name_en: uniq(), slug })]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });
});

describe('update', () => {
  const patch = (id: string, body: unknown) => call('PATCH', `/api/categories/${id}`, body);

  it('changes only what differs; CATEGORY_UPDATED {diff}', async () => {
    const c = await addCategory(h.db, { nameAr: 'old' });
    const res = await patch(c.id, { name_en: c.nameEn, name_ar: 'new' });
    expect(res.statusCode).toBe(200);
    expect(res.json().name_ar).toBe('new');
    const ev = await last(INVENTORY_EVENT.CATEGORY_UPDATED);
    expect(ev).toMatchObject({ refType: 'category', refId: c.id, payload: { diff: { name_ar: { from: 'old', to: 'new' } } } });
  });

  it('every writable key reaches its own column', async () => {
    const c = await addCategory(h.db);
    const t = uniq();
    const res = await patch(c.id, { name_en: `${t}-en`, name_ar: `${t}-ar`, slug: `${t}-slug`, is_active: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name_en: `${t}-en`, name_ar: `${t}-ar`, slug: `${t}-slug`, is_active: false });
    expect(await row(c.id)).toMatchObject({ nameEn: `${t}-en`, nameAr: `${t}-ar`, slug: `${t}-slug`, isActive: false });
  });

  it('a no-op writes nothing', async () => {
    const c = await addCategory(h.db);
    const before = await total();
    for (const body of [{}, { name_en: c.nameEn, is_active: true }]) {
      const res = await patch(c.id, body);
      expect(res.statusCode).toBe(200);
      expect(res.json().name_en).toBe(c.nameEn);
    }
    expect(await total()).toBe(before);
  });

  it('null name_en is dropped', async () => {
    const c = await addCategory(h.db);
    const res = await patch(c.id, { name_en: null, name_ar: 'z' });
    expect(res.statusCode).toBe(200);
    expect(res.json().name_en).toBe(c.nameEn);
    expect((await row(c.id))?.nameAr).toBe('z');
  });

  it('a taken slug or name → 409', async () => {
    const a = await addCategory(h.db);
    const b = await addCategory(h.db);
    const before = await total();
    const s = await patch(b.id, { slug: a.slug });
    expect([s.statusCode, s.json()]).toEqual([409, { detail: 'Category slug already exists' }]);
    const n = await patch(b.id, { name_en: a.nameEn });
    expect([n.statusCode, n.json()]).toEqual([409, { detail: 'Category name already exists' }]);
    expect(await total()).toBe(before);
  });

  it("is_active 'yes' → 422 bool_type", async () => {
    const c = await addCategory(h.db);
    const res = await patch(c.id, { is_active: 'yes' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'bool_type', loc: ['body', 'is_active'] });
  });

  it('404', async () => {
    expect((await patch('nope', { name_en: 'x' })).json()).toEqual({ detail: 'Category not found' });
    expect((await patch('nope', {})).statusCode).toBe(404);
  });
});

describe('delete', () => {
  const del = (id: string, q = '') => call('DELETE', `/api/categories/${id}${q}`);

  it('soft: inactive, one CATEGORY_DELETED; again → 204 and no second row', async () => {
    const c = await addCategory(h.db);
    const before = await count(INVENTORY_EVENT.CATEGORY_DELETED);
    expect((await del(c.id)).statusCode).toBe(204);
    expect((await row(c.id))?.isActive).toBe(false);
    expect(await last(INVENTORY_EVENT.CATEGORY_DELETED)).toMatchObject({ refType: 'category', refId: c.id, payload: { soft_delete: true } });
    const again = await del(c.id);
    expect(again.statusCode).toBe(204);
    expect(again.body).toBe('');
    expect(await count(INVENTORY_EVENT.CATEGORY_DELETED)).toBe(before + 1);
  });

  it('hard, unused → 204, row gone, CATEGORY_HARD_DELETED {name_en, name_ar, slug}', async () => {
    const c = await addCategory(h.db, { nameAr: 'ع' });
    expect((await del(c.id, '?hard=true')).statusCode).toBe(204);
    expect(await row(c.id)).toBeUndefined();
    expect(await last(INVENTORY_EVENT.CATEGORY_HARD_DELETED)).toMatchObject({
      refType: 'category',
      refId: c.id,
      payload: { name_en: c.nameEn, name_ar: 'ع', slug: c.slug },
    });
  });

  it("hard, used by a product → 409 with Python's text, nothing deleted, no ledger row", async () => {
    const c = await addCategory(h.db);
    await addProduct(h.db, { categoryId: c.id });
    const before = await total();
    const res = await del(c.id, '?hard=true');
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Cannot permanently delete: this category is used by products. Reassign or deactivate instead.' });
    expect(await row(c.id)).toBeDefined();
    expect(await total()).toBe(before);
  });

  it('a foreign key the guard does not know → 23503 is still a 409, nothing written', async () => {
    const c = await addCategory(h.db);
    await h.db.execute(sql`CREATE TABLE IF NOT EXISTS scratch_cat_ref (id serial PRIMARY KEY, cid varchar REFERENCES categories(id))`);
    await h.db.execute(sql`INSERT INTO scratch_cat_ref (cid) VALUES (${c.id})`);
    const before = await total();
    try {
      const res = await del(c.id, '?hard=true');
      expect(res.statusCode).toBe(409);
      expect(await row(c.id)).toBeDefined();
      expect(await total()).toBe(before);
    } finally {
      await h.db.execute(sql`DROP TABLE scratch_cat_ref`);
    }
  });

  it('404 soft and hard', async () => {
    for (const q of ['', '?hard=true']) {
      const res = await del('nope', q);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ detail: 'Category not found' });
    }
  });
});

describe('ledger', () => {
  it('the ledger order is CREATED, UPDATED, DELETED and the chain verifies', async () => {
    const id = (await create({ name_en: uniq() })).json().id as string;
    await call('PATCH', `/api/categories/${id}`, { name_ar: 'x' });
    await call('DELETE', `/api/categories/${id}`);
    const mine = (await ledgerRows(h.db)).filter((r) => r.refId === id).map((r) => r.eventType);
    expect(mine).toEqual(['CATEGORY_CREATED', 'CATEGORY_UPDATED', 'CATEGORY_DELETED']);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});
