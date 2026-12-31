import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyAuthAuditChain } from '../../../src/core/auth-audit.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { authAuditLog, users } from '../../../src/db/schema.js';
import { addUser, adminCookie, auditRows, harness, ledgerRows, login, sessionOf, type Harness } from '../../helpers/app.js';

let h: Harness;
let admin: string;
let cashier: string;
let adminId: string;
const PW = 'Cashier-Pass-1';
const STAFF_KEYS = ['id', 'email', 'name', 'role', 'is_active', 'created_at'];

beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: PW });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', PW));
  adminId = (await h.db.select().from(users).where(eq(users.role, 'ADMIN')))[0]!.id;
});
afterAll(() => h.close());

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, cookie: string | null = admin) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = (payload: unknown) => call('POST', '/api/staff', payload);
const row = async (id: string) => (await h.db.select().from(users).where(eq(users.id, id)))[0]!;
const rowsOf = (type: string) => ledgerRows(h.db, type);
const count = async (type: string) => (await rowsOf(type)).length;
const diffOf = async () => ((await rowsOf(INVENTORY_EVENT.STAFF_UPDATED)).at(-1)?.payload as { diff: unknown }).diff;
const fresh = async (email: string, extra: { isActive?: boolean } = {}) => addUser(h.db, { email, password: PW, ...extra });
const me = (cookie: string) => call('GET', '/api/auth/me', undefined, cookie);
const chainOk = async () => expect((await verifyInventoryChain(h.db)).ok).toBe(true);

describe('access', () => {
  it('each of the four routes: no session → 401, cashier → 403', async () => {
    const routes: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string]> = [
      ['GET', '/api/staff'],
      ['POST', '/api/staff'],
      ['PATCH', '/api/staff/x'],
      ['DELETE', '/api/staff/x'],
    ];
    for (const [m, url] of routes) {
      expect((await call(m, url, m === 'POST' || m === 'PATCH' ? {} : undefined, null)).statusCode).toBe(401);
      const res = await call(m, url, m === 'POST' || m === 'PATCH' ? {} : undefined, cashier);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
  });

  it('/api/staff/ → 404', async () => {
    expect((await call('GET', '/api/staff/')).statusCode).toBe(404);
    expect((await call('POST', '/api/staff/', {})).statusCode).toBe(404);
  });
});

describe('list', () => {
  it('lists only cashiers, newest first, without hashes', async () => {
    const a = await fresh('list-a@example.test');
    const b = await fresh('list-b@example.test');
    const res = await call('GET', '/api/staff');
    expect(res.statusCode).toBe(200);
    const list = res.json() as Array<Record<string, unknown>>;
    expect(list.every((u) => u.role === 'CASHIER')).toBe(true);
    expect(list.map((u) => u.id)).not.toContain(adminId);
    for (const u of list) expect(Object.keys(u)).toEqual(STAFF_KEYS);
    const ids = list.map((u) => u.id);
    expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
  });
});

describe('create', () => {
  it("201 StaffOut; STAFF_CREATED payload is exactly {email, name, role: 'CASHIER', is_active: true}", async () => {
    const res = await create({ email: 'new@example.test', name: 'New One', password: 'Longenough1' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(STAFF_KEYS);
    expect(body).toMatchObject({ email: 'new@example.test', name: 'New One', role: 'CASHIER', is_active: true });
    const last = (await rowsOf(INVENTORY_EVENT.STAFF_CREATED)).at(-1)!;
    expect(last).toMatchObject({ refType: 'user', refId: body.id, actorUserId: adminId });
    expect(last.payload).toEqual({ email: 'new@example.test', name: 'New One', role: 'CASHIER', is_active: true });
    await chainOk();
  });

  it("duplicate → 400 'Email already in use'", async () => {
    await create({ email: 'dup@example.test', name: 'D', password: 'Longenough1' });
    const before = await count(INVENTORY_EVENT.STAFF_CREATED);
    const res = await create({ email: 'dup@example.test', name: 'D2', password: 'Longenough1' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'Email already in use' });
    expect(await count(INVENTORY_EVENT.STAFF_CREATED)).toBe(before);
  });

  it("A1: '  Sara@Gmail.com ' is stored as 'sara@gmail.com' and signs in as 'SARA@gmail.com'", async () => {
    const res = await create({ email: '  Sara@Gmail.com ', name: 'Sara', password: 'Longenough1' });
    expect(res.statusCode).toBe(201);
    expect(res.json().email).toBe('sara@gmail.com');
    expect((await row(res.json().id)).email).toBe('sara@gmail.com');
    expect((await login(h.app, 'SARA@gmail.com', 'Longenough1')).statusCode).toBe(200);
  });

  it("A1: 'SARA@gmail.com' after 'sara@gmail.com' → 400", async () => {
    await create({ email: 'sara2@gmail.com', name: 'S', password: 'Longenough1' });
    const res = await create({ email: 'SARA2@gmail.com', name: 'S', password: 'Longenough1' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'Email already in use' });
  });

  it("A1: 'sara' → 422 value_error with email-validator's reason", async () => {
    const res = await create({ email: 'sara', name: 'S', password: 'Longenough1' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({
      type: 'value_error',
      loc: ['body', 'email'],
      ctx: { reason: 'An email address must have an @-sign.' },
    });
  });

  it("A2: '' and 'short' → 422 string_too_short {min_length: 8}, input null, no user created", async () => {
    const before = await h.db.select().from(users);
    for (const password of ['', 'short']) {
      const res = await create({ email: 'tooshort@example.test', name: 'S', password });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toEqual({
        type: 'string_too_short',
        loc: ['body', 'password'],
        msg: 'String should have at least 8 characters',
        input: null,
        ctx: { min_length: 8 },
      });
    }
    expect(await h.db.select().from(users)).toHaveLength(before.length);
  });

  it('a NUL in the password → 422 value_error, input null', async () => {
    const res = await create({ email: 'nul@example.test', name: 'S', password: 'abcdefgh\0' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', 'password'], input: null });
  });

  it('a NUL in the name → 422 value_error at body.name, nothing written', async () => {
    const before = (await h.db.select().from(users)).length;
    const res = await create({ email: 'nul-name@example.test', name: 'a\0b', password: PW });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', 'name'] });
    expect(await h.db.select().from(users)).toHaveLength(before);
  });

  it("a password of 73 bytes → 422 with PasswordTooLongError's message", async () => {
    const res = await create({ email: 'long@example.test', name: 'S', password: 'a'.repeat(73) });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toContain('73 bytes');
    expect((await h.db.select().from(users).where(eq(users.email, 'long@example.test')))).toHaveLength(0);
  });

  it('a password of exactly 72 bytes is accepted', async () => {
    expect((await create({ email: 'edge72@example.test', name: 'S', password: 'a'.repeat(72) })).statusCode).toBe(201);
  });

  it('token_version and is_active: false in the body are ignored; no role makes a CASHIER', async () => {
    const res = await create({ email: 'ign@example.test', name: 'S', password: 'Longenough1', token_version: 9, is_active: false });
    expect(res.statusCode).toBe(201);
    expect(await row(res.json().id)).toMatchObject({ role: 'CASHIER', isActive: true, tokenVersion: 0 });
  });

  it("role SALES makes a showroom account (STAFF_CREATED says so); role 'ADMIN', 'ACCOUNTANT' or 'MANAGER' → 422 enum, nothing written", async () => {
    const res = await create({ email: 'sales-new@example.test', name: 'Showroom', password: 'Longenough1', role: 'SALES' });
    expect([res.statusCode, res.json().role]).toEqual([201, 'SALES']);
    expect((await rowsOf(INVENTORY_EVENT.STAFF_CREATED)).at(-1)).toMatchObject({ refId: res.json().id, payload: { role: 'SALES' } });
    for (const role of ['ADMIN', 'ACCOUNTANT', 'MANAGER']) {
      const r = await create({ email: `no-${role.toLowerCase()}@example.test`, name: 'X', password: 'Longenough1', role });
      expect([r.statusCode, r.json().detail[0].type, r.json().detail[0].loc]).toEqual([422, 'enum', ['body', 'role']]);
    }
  });
});

describe('update', () => {
  it('name change → STAFF_UPDATED {diff: {name}}; sessions survive', async () => {
    const u = await fresh('upd-name@example.test');
    const cookie = sessionOf(await login(h.app, u.email, PW));
    const res = await call('PATCH', `/api/staff/${u.id}`, { name: 'Renamed' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: u.id, name: 'Renamed' });
    expect(await diffOf()).toEqual({ name: { from: 'Test User', to: 'Renamed' } });
    expect((await rowsOf(INVENTORY_EVENT.STAFF_UPDATED)).at(-1)).toMatchObject({ refType: 'user', refId: u.id, actorUserId: adminId });
    expect((await me(cookie)).statusCode).toBe(200);
    expect((await row(u.id)).tokenVersion).toBe(0);
  });

  it('one real change with the other field null leaves that field as it was (null means unchanged, never a write)', async () => {
    const u = await fresh('upd-mixed-null@example.test');
    expect((await call('PATCH', `/api/staff/${u.id}`, { name: 'Only name', is_active: null })).statusCode).toBe(200);
    expect(await row(u.id)).toMatchObject({ name: 'Only name', isActive: true });
    expect((await call('PATCH', `/api/staff/${u.id}`, { name: null, is_active: false })).statusCode).toBe(200);
    expect(await row(u.id)).toMatchObject({ name: 'Only name', isActive: false });
  });

  it("password reset → diff password_hash '***'; the cashier's old cookie gets 401 'Session expired'; the new password signs in", async () => {
    const u = await fresh('upd-pw@example.test');
    const cookie = sessionOf(await login(h.app, u.email, PW));
    const res = await call('PATCH', `/api/staff/${u.id}`, { password: 'Brand-New-Pass-2' });
    expect(res.statusCode).toBe(200);
    expect(await diffOf()).toEqual({ password_hash: { from: '***', to: '***' } });
    const old = await me(cookie);
    expect(old.statusCode).toBe(401);
    expect(old.json()).toEqual({ detail: 'Session expired' });
    expect((await login(h.app, u.email, 'Brand-New-Pass-2')).statusCode).toBe(200);
    expect((await login(h.app, u.email, PW)).statusCode).toBe(401);
  });

  it("A2: '' and 'short' → 422, nothing changed", async () => {
    const u = await fresh('upd-short@example.test');
    for (const password of ['', 'short']) {
      const res = await call('PATCH', `/api/staff/${u.id}`, { name: 'X', password });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'string_too_short', loc: ['body', 'password'], input: null, ctx: { min_length: 8 } });
    }
    expect(await row(u.id)).toMatchObject({ name: 'Test User', tokenVersion: 0 });
  });

  it('a NUL in the password → 422 value_error, input null, nothing changed', async () => {
    const u = await fresh('upd-nul@example.test');
    const res = await call('PATCH', `/api/staff/${u.id}`, { name: 'X', password: 'abcdefgh\0' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', 'password'], input: null });
    expect((await row(u.id)).name).toBe('Test User');
  });

  it('a NUL in the name → 422 value_error at body.name, nothing changed', async () => {
    const u = await fresh('upd-nul-name@example.test');
    const res = await call('PATCH', `/api/staff/${u.id}`, { name: 'a\0b' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', 'name'] });
    expect((await row(u.id)).name).toBe('Test User');
  });

  it('a NUL in the :id of PATCH, DELETE, unlock and force-logout → 422 value_error at path.id, never 500', async () => {
    for (const [m, url] of [
      ['PATCH', '/api/staff/%00'],
      ['DELETE', '/api/staff/%00'],
      ['POST', '/api/staff/%00/unlock'],
      ['POST', '/api/staff/%00/force-logout'],
    ] as const) {
      const res = await call(m, url, m === 'PATCH' ? {} : undefined);
      expect(res.statusCode, url).toBe(422);
      expect(res.json().detail[0], url).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
    }
  });

  it('73-byte password → 422 and the name in the same body is not applied', async () => {
    const u = await fresh('upd-long@example.test');
    const res = await call('PATCH', `/api/staff/${u.id}`, { name: 'X', password: 'a'.repeat(73) });
    expect(res.statusCode).toBe(422);
    expect(await row(u.id)).toMatchObject({ name: 'Test User', tokenVersion: 0 });
  });

  it('a 73-byte password on an unknown id → 422 (Python 404) and on a duplicate email → 422 (Python 400)', async () => {
    const long = 'a'.repeat(73);
    expect((await call('PATCH', '/api/staff/no-such-id', { password: long })).statusCode).toBe(422);
    await create({ email: 'dup73@example.test', name: 'D', password: 'Longenough1' });
    expect((await create({ email: 'dup73@example.test', name: 'D', password: long })).statusCode).toBe(422);
  });

  it('deactivate → sessions end; reactivate does not revive the old token; reactivating does not itself end new sessions', async () => {
    const u = await fresh('upd-active@example.test');
    const old = sessionOf(await login(h.app, u.email, PW));
    expect((await call('PATCH', `/api/staff/${u.id}`, { is_active: false })).json().is_active).toBe(false);
    expect((await me(old)).statusCode).toBe(401);
    expect((await row(u.id)).tokenVersion).toBe(1);
    expect((await call('PATCH', `/api/staff/${u.id}`, { is_active: true })).json().is_active).toBe(true);
    expect((await me(old)).statusCode).toBe(401);
    const fresher = sessionOf(await login(h.app, u.email, PW));
    expect((await row(u.id)).tokenVersion).toBe(1);
    expect((await me(fresher)).statusCode).toBe(200);
  });

  it('deactivating an already inactive user writes no row and does not bump', async () => {
    const u = await fresh('upd-inactive@example.test', { isActive: false });
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    const res = await call('PATCH', `/api/staff/${u.id}`, { is_active: false });
    expect(res.statusCode).toBe(200);
    expect(await count(INVENTORY_EVENT.STAFF_UPDATED)).toBe(before);
    expect((await row(u.id)).tokenVersion).toBe(0);
  });

  it('all-null body → 200, no row', async () => {
    const u = await fresh('upd-null@example.test');
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    const res = await call('PATCH', `/api/staff/${u.id}`, { name: null, password: null, is_active: null });
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('Test User');
    expect(await count(INVENTORY_EVENT.STAFF_UPDATED)).toBe(before);
  });

  it.each([
    [{ name: null, is_active: false }, { name: 'Test User', isActive: false }, { is_active: { from: true, to: false } }],
    [{ name: 'New Name', is_active: null }, { name: 'New Name', isActive: true }, { name: { from: 'Test User', to: 'New Name' } }],
  ])('a null beside a change leaves its field unchanged: %j', async (body, want, diff) => {
    const u = await fresh(`upd-mixed-${body.name === null ? 'name' : 'active'}@example.test`);
    const res = await call('PATCH', `/api/staff/${u.id}`, body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: want.name, is_active: want.isActive });
    expect(await row(u.id)).toMatchObject(want);
    expect(await diffOf()).toEqual(diff);
  });

  it("admin id or unknown id → 404 'Staff not found'", async () => {
    for (const id of [adminId, 'no-such-id']) {
      const res = await call('PATCH', `/api/staff/${id}`, { name: 'X' });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ detail: 'Staff not found' });
    }
    expect((await row(adminId)).name).not.toBe('X');
  });

  it("role CASHIER → SALES → STAFF_UPDATED {diff: {role}}, every session ends; role 'ADMIN' → 422, nothing changed", async () => {
    const u = await fresh('upd-role@example.test');
    const cookie = sessionOf(await login(h.app, u.email, PW));
    const res = await call('PATCH', `/api/staff/${u.id}`, { role: 'SALES' });
    expect([res.statusCode, res.json().role]).toEqual([200, 'SALES']);
    expect(await diffOf()).toEqual({ role: { from: 'CASHIER', to: 'SALES' } });
    expect((await me(cookie)).statusCode).toBe(401);
    expect((await row(u.id)).tokenVersion).toBe(1);
    const admin = await call('PATCH', `/api/staff/${u.id}`, { role: 'ADMIN' });
    expect(admin.statusCode).toBe(422);
    expect(await row(u.id)).toMatchObject({ role: 'SALES', tokenVersion: 1 });
  });

  it('role null leaves the role as it is while the name changes', async () => {
    const u = await fresh('upd-role-null@example.test');
    const res = await call('PATCH', `/api/staff/${u.id}`, { role: null, name: 'Renamed' });
    expect([res.statusCode, res.json().name, res.json().role]).toEqual([200, 'Renamed', 'CASHIER']);
  });

  it('email, token_version and password_hash in the body change nothing', async () => {
    const u = await fresh('upd-extra@example.test');
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    const res = await call('PATCH', `/api/staff/${u.id}`, { email: 'other@example.test', token_version: 5, password_hash: 'x' });
    expect(res.statusCode).toBe(200);
    expect(await row(u.id)).toMatchObject({ email: u.email, role: 'CASHIER', tokenVersion: 0, passwordHash: u.passwordHash });
    expect(await count(INVENTORY_EVENT.STAFF_UPDATED)).toBe(before);
  });

  it("is_active 'yes', 1, 'true' → 422 bool_type, nothing changed", async () => {
    const u = await fresh('upd-bool@example.test');
    for (const is_active of ['yes', 1, 'true']) {
      const res = await call('PATCH', `/api/staff/${u.id}`, { is_active });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'bool_type', loc: ['body', 'is_active'] });
    }
    expect(await row(u.id)).toMatchObject({ isActive: true, tokenVersion: 0 });
  });

  it('password plus is_active: false in one PATCH → token_version +1 once, one STAFF_UPDATED', async () => {
    const u = await fresh('upd-both@example.test');
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    expect((await call('PATCH', `/api/staff/${u.id}`, { password: 'Brand-New-Pass-2', is_active: false })).statusCode).toBe(200);
    expect((await row(u.id)).tokenVersion).toBe(1);
    expect(await count(INVENTORY_EVENT.STAFF_UPDATED)).toBe(before + 1);
    expect(await diffOf()).toEqual({ is_active: { from: true, to: false }, password_hash: { from: '***', to: '***' } });
  });
});

describe('delete', () => {
  it('204; is_active false; session ends; one STAFF_UPDATED row', async () => {
    const u = await fresh('del@example.test');
    const cookie = sessionOf(await login(h.app, u.email, PW));
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    const res = await call('DELETE', `/api/staff/${u.id}`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await row(u.id)).toMatchObject({ isActive: false, tokenVersion: 1 });
    expect((await me(cookie)).statusCode).toBe(401);
    expect(await count(INVENTORY_EVENT.STAFF_UPDATED)).toBe(before + 1);
    expect(await diffOf()).toEqual({ is_active: { from: true, to: false } });
    expect((await rowsOf(INVENTORY_EVENT.STAFF_UPDATED)).at(-1)).toMatchObject({ refType: 'user', refId: u.id, actorUserId: adminId });
  });

  it('second delete → 204, no new row, no extra bump', async () => {
    const u = await fresh('del2@example.test');
    await call('DELETE', `/api/staff/${u.id}`);
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    expect((await call('DELETE', `/api/staff/${u.id}`)).statusCode).toBe(204);
    expect(await count(INVENTORY_EVENT.STAFF_UPDATED)).toBe(before);
    expect((await row(u.id)).tokenVersion).toBe(1);
  });

  it('admin id or unknown id → 404', async () => {
    for (const id of [adminId, 'no-such-id']) {
      const res = await call('DELETE', `/api/staff/${id}`);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ detail: 'Staff not found' });
    }
    expect((await row(adminId)).isActive).toBe(true);
  });
});

describe('races', () => {
  it('two POSTs with one email → one 201, one 400, one STAFF_CREATED', async () => {
    const before = await count(INVENTORY_EVENT.STAFF_CREATED);
    const rs = await Promise.all([
      create({ email: 'race@example.test', name: 'A', password: 'Longenough1' }),
      create({ email: 'RACE@example.test', name: 'B', password: 'Longenough1' }),
    ]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 400]);
    expect(await count(INVENTORY_EVENT.STAFF_CREATED)).toBe(before + 1);
    await chainOk();
  });

  it('two DELETEs → both 204, one row, token_version 1', async () => {
    const u = await fresh('race-del@example.test');
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    const rs = await Promise.all([call('DELETE', `/api/staff/${u.id}`), call('DELETE', `/api/staff/${u.id}`)]);
    expect(rs.map((r) => r.statusCode)).toEqual([204, 204]);
    expect(await count(INVENTORY_EVENT.STAFF_UPDATED)).toBe(before + 1);
    expect((await row(u.id)).tokenVersion).toBe(1);
    await chainOk();
  });

  it("two PATCHes (name A and B) → two rows, the second's from equals the first's to", async () => {
    const u = await fresh('race-patch@example.test');
    const before = await count(INVENTORY_EVENT.STAFF_UPDATED);
    const rs = await Promise.all([call('PATCH', `/api/staff/${u.id}`, { name: 'A' }), call('PATCH', `/api/staff/${u.id}`, { name: 'B' })]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200]);
    const rows = (await rowsOf(INVENTORY_EVENT.STAFF_UPDATED)).slice(before);
    expect(rows).toHaveLength(2);
    const [first, second] = rows.map((r) => (r.payload as { diff: { name: { from: string; to: string } } }).diff.name);
    expect(second!.from).toBe(first!.to);
    await chainOk();
  });
});

const post = (url: string, cookie: string | null = admin) => h.app.inject({ method: 'POST', url, headers: cookie ? { cookie } : {} });
const failLogin = (email: string) => login(h.app, email, 'wrong-password-x');
const failTimes = async (email: string, n: number) => {
  for (let i = 0; i < n; i++) await failLogin(email);
};
const unlockedRows = async (email: string) =>
  (await auditRows(h.db)).filter((r) => r.eventType === 'ACCOUNT_UNLOCKED' && r.claimedEmail === email);

describe('unlock', () => {
  it('releases a locked cashier at once: login then succeeds', async () => {
    const u = await fresh('unlock-a@example.test');
    await failTimes(u.email, 10);
    expect((await login(h.app, u.email, PW)).statusCode).toBe(429);
    const res = await post(`/api/staff/${u.id}/unlock`);
    expect(res.statusCode).toBe(204);
    expect((await login(h.app, u.email, PW)).statusCode).toBe(200);
  });

  it('resets the count but is not an exemption: ten more failures lock again', async () => {
    const u = await fresh('unlock-b@example.test');
    await failTimes(u.email, 10);
    await post(`/api/staff/${u.id}/unlock`);
    await failTimes(u.email, 9);
    expect((await login(h.app, u.email, PW)).statusCode).toBe(200);
    await failTimes(u.email, 10);
    expect((await login(h.app, u.email, PW)).statusCode).toBe(429);
  });

  it("works on the admin's own email", async () => {
    await failTimes('owner@example.test', 10);
    expect((await login(h.app, 'owner@example.test', 'Owner-Pass-2026')).statusCode).toBe(429);
    expect((await post(`/api/staff/${adminId}/unlock`)).statusCode).toBe(204);
    expect((await login(h.app, 'owner@example.test', 'Owner-Pass-2026')).statusCode).toBe(200);
  });

  it('an account that is not locked → 204 and one ACCOUNT_UNLOCKED row naming both, with the capped User-Agent', async () => {
    const u = await fresh('unlock-c@example.test');
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/staff/${u.id}/unlock`,
      headers: { cookie: admin, 'user-agent': 'u'.repeat(600) },
    });
    expect(res.statusCode).toBe(204);
    const rows = await unlockedRows(u.email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: u.id, detail: `unlocked by admin ${adminId}` });
    expect(rows[0]!.userAgent).toHaveLength(512);
  });

  it('unknown id → 404; cashier → 403; no session → 401', async () => {
    const res = await post('/api/staff/nope/unlock');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Staff not found' });
    expect((await post('/api/staff/nope/unlock', cashier)).statusCode).toBe(403);
    expect((await post('/api/staff/nope/unlock', null)).statusCode).toBe(401);
    const before = (await h.db.select().from(authAuditLog)).length;
    expect((await post('/api/staff/nope/unlock')).statusCode).toBe(404);
    expect((await h.db.select().from(authAuditLog)).length).toBe(before);
  });

  it('verifyAuthAuditChain is intact after unlocks', async () => {
    expect((await verifyAuthAuditChain(h.db)).status).toBe('intact');
  });
});

describe('force-logout', () => {
  it("the cashier's cookie then gets 401 'Session expired'; the cashier signs straight back in", async () => {
    const u = await fresh('fl-a@example.test');
    const cookie = sessionOf(await login(h.app, u.email, PW));
    expect((await me(cookie)).statusCode).toBe(200);
    expect((await post(`/api/staff/${u.id}/force-logout`)).statusCode).toBe(204);
    const res = await me(cookie);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Session expired' });
    expect((await login(h.app, u.email, PW)).statusCode).toBe(200);
  });

  it('reaches every role (ADMIN, ACCOUNTANT, MANAGER)', async () => {
    for (const role of ['ADMIN', 'ACCOUNTANT', 'MANAGER'] as const) {
      const u = await addUser(h.db, { email: `fl-${role.toLowerCase()}@example.test`, password: PW, role });
      expect((await post(`/api/staff/${u.id}/force-logout`)).statusCode).toBe(204);
      expect((await row(u.id)).tokenVersion).toBe(1);
    }
  });

  it('payload {email, token_version: {from: 0, to: 1}} with ref user and the admin as actor', async () => {
    const u = await fresh('fl-b@example.test');
    await post(`/api/staff/${u.id}/force-logout`);
    const last = (await rowsOf(INVENTORY_EVENT.STAFF_FORCE_LOGOUT)).at(-1)!;
    expect(last).toMatchObject({ refType: 'user', refId: u.id, actorUserId: adminId });
    expect(last.payload).toEqual({ email: u.email, token_version: { from: 0, to: 1 } });
    await chainOk();
  });

  it('unknown → 404; cashier → 403', async () => {
    expect((await post('/api/staff/nope/force-logout')).statusCode).toBe(404);
    expect((await post('/api/staff/nope/force-logout', cashier)).statusCode).toBe(403);
  });

  it('race: two at once → token_version 2, rows 0→1 and 1→2 in chain order', async () => {
    const u = await fresh('fl-race@example.test');
    const before = await count(INVENTORY_EVENT.STAFF_FORCE_LOGOUT);
    const rs = await Promise.all([post(`/api/staff/${u.id}/force-logout`), post(`/api/staff/${u.id}/force-logout`)]);
    expect(rs.map((r) => r.statusCode)).toEqual([204, 204]);
    expect((await row(u.id)).tokenVersion).toBe(2);
    const rows = (await rowsOf(INVENTORY_EVENT.STAFF_FORCE_LOGOUT)).slice(before);
    expect(rows.map((r) => (r.payload as { token_version: unknown }).token_version)).toEqual([
      { from: 0, to: 1 },
      { from: 1, to: 2 },
    ]);
    await chainOk();
  });
});
