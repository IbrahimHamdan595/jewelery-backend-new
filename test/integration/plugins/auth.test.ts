import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createJwt, type Jwt } from '../../../src/core/jwt.js';
import { users } from '../../../src/db/schema.js';
import { authHooks, AUTH_COOKIE, signedIn } from '../../../src/plugins/auth.js';
import { addUser, harness, testConfig, type Harness } from '../../helpers/app.js';

let h: Harness;
let jwt: Jwt;
const tokenOf = (u: { id: string; role: string; tokenVersion: number }) => jwt.issueToken(u);

beforeAll(async () => {
  h = await harness();
  jwt = await createJwt(testConfig().jwt);
  const auth = authHooks(h.db, jwt);
  h.app.get('/t/me', { preValidation: auth.requireUser }, async (req) => ({ id: signedIn(req).id }));
  h.app.get('/t/admin', { preValidation: auth.requireAdmin }, async () => ({ ok: true }));
  h.app.get('/t/accounting', { preValidation: auth.requireAccounting }, async () => ({ ok: true }));
  h.app.get('/t/cashier', { preValidation: auth.requireCashier }, async () => ({ ok: true }));
  h.app.get('/t/not-sales', { preValidation: auth.denySales }, async () => ({ ok: true }));
  await h.app.ready();
});
afterAll(() => h.close());

const get = (url: string, headers: Record<string, string> = {}) => h.app.inject({ method: 'GET', url, headers });

describe('session guard', () => {
  it('no token → 401 Not authenticated', async () => {
    const res = await get('/t/me');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Not authenticated' });
  });

  it('garbage token → 401 Invalid token', async () => {
    expect((await get('/t/me', { authorization: 'Bearer nope' })).json()).toEqual({ detail: 'Invalid token' });
  });

  it('a live session works from the bearer header and from the cookie; the header wins', async () => {
    const u = await addUser(h.db, { email: 'live@example.test', password: 'pw-live-1' });
    const t = await tokenOf(u);
    expect((await get('/t/me', { authorization: `Bearer ${t}` })).json()).toEqual({ id: u.id });
    expect((await get('/t/me', { cookie: `${AUTH_COOKIE}=${t}` })).json()).toEqual({ id: u.id });
    expect((await get('/t/me', { authorization: `Bearer ${t}`, cookie: `${AUTH_COOKIE}=junk` })).statusCode).toBe(200);
  });

  it("token of a user deactivated after issue → 401 'User not found or inactive'", async () => {
    const u = await addUser(h.db, { email: 'gone@example.test', password: 'pw-gone-1' });
    const t = await tokenOf(u);
    await h.db.update(users).set({ isActive: false }).where(eq(users.id, u.id));
    const res = await get('/t/me', { authorization: `Bearer ${t}` });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'User not found or inactive' });
  });

  it('token of a user that does not exist → 401 User not found or inactive', async () => {
    const t = await tokenOf({ id: 'no-such-user', role: 'CASHIER', tokenVersion: 0 });
    expect((await get('/t/me', { authorization: `Bearer ${t}` })).json()).toEqual({ detail: 'User not found or inactive' });
  });

  it("token with ver behind token_version → 401 'Session expired'", async () => {
    const u = await addUser(h.db, { email: 'stale@example.test', password: 'pw-stale-1' });
    const t = await tokenOf(u);
    await h.db.update(users).set({ tokenVersion: 1 }).where(eq(users.id, u.id));
    const res = await get('/t/me', { authorization: `Bearer ${t}` });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Session expired' });
  });

  it('requireAdmin: 403 for a cashier, 200 for an admin', async () => {
    const cashier = await addUser(h.db, { email: 'cash@example.test', password: 'pw-cash-1' });
    const boss = await addUser(h.db, { email: 'boss@example.test', password: 'pw-boss-1', role: 'ADMIN' });
    const denied = await get('/t/admin', { authorization: `Bearer ${await tokenOf(cashier)}` });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ detail: 'Admin access required' });
    expect((await get('/t/admin', { authorization: `Bearer ${await tokenOf(boss)}` })).statusCode).toBe(200);
    expect((await get('/t/admin')).statusCode).toBe(401);
  });

  it("requireAccounting: ADMIN and ACCOUNTANT pass; CASHIER and MANAGER → 403 'Accounting access required'; no session → 401 'Not authenticated'", async () => {
    for (const role of ['ADMIN', 'ACCOUNTANT'] as const) {
      const u = await addUser(h.db, { email: `${role.toLowerCase()}@example.test`, password: 'pw-role-1', role });
      expect((await get('/t/accounting', { authorization: `Bearer ${await tokenOf(u)}` })).json()).toEqual({ ok: true });
    }
    for (const role of ['CASHIER', 'MANAGER'] as const) {
      const u = await addUser(h.db, { email: `${role.toLowerCase()}@example.test`, password: 'pw-role-1', role });
      const res = await get('/t/accounting', { authorization: `Bearer ${await tokenOf(u)}` });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Accounting access required' });
    }
    const none = await get('/t/accounting');
    expect(none.statusCode).toBe(401);
    expect(none.json()).toEqual({ detail: 'Not authenticated' });
  });

  // who may take money at the till, and who may not see the back-office lists (re-audit)
  it.each([
    ['/t/cashier', ['ADMIN', 'CASHIER'], ['ACCOUNTANT', 'MANAGER', 'SALES'], 'Cashier access required'],
    ['/t/not-sales', ['ADMIN', 'CASHIER', 'ACCOUNTANT', 'MANAGER'], ['SALES'], 'Not available to showroom staff'],
  ] as const)('%s: %j pass, %j → 403', async (url, pass, denied, detail) => {
    for (const role of [...pass, ...denied]) {
      const u = await addUser(h.db, { email: `${url.slice(3)}-${role.toLowerCase()}@example.test`, password: 'pw-role-1', role });
      const res = await get(url, { authorization: `Bearer ${await tokenOf(u)}` });
      if ((pass as readonly string[]).includes(role)) expect(res.json(), role).toEqual({ ok: true });
      else expect([res.statusCode, res.json()], role).toEqual([403, { detail }]);
    }
    expect((await get(url)).statusCode).toBe(401);
  });

  it('sessionUser answers null instead of 401', async () => {
    const auth = authHooks(h.db, jwt);
    const u = await addUser(h.db, { email: 'sess@example.test', password: 'pw-sess-1' });
    const req = (headers: Record<string, string>) => ({ headers, cookies: {} }) as never;
    expect(await auth.sessionUser(req({}))).toBeNull();
    expect((await auth.sessionUser(req({ authorization: `Bearer ${await tokenOf(u)}` })))?.id).toBe(u.id);
  });
});
