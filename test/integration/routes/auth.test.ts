import rateLimit from '@fastify/rate-limit';
import bcrypt from 'bcrypt';
import { eq, sql } from 'drizzle-orm';
import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgRateLimitStore } from '../../../src/core/rate-limit-store.js';
import { DUMMY_PASSWORD_HASH } from '../../../src/core/password.js';
import { users } from '../../../src/db/schema.js';
import { buildApp } from '../../../src/app.js';
import { ADMIN, addUser, auditRows, freshIp, freshMinute, harness, login, sessionOf, testConfig, TEST_JWT_SECRET, type Harness } from '../../helpers/app.js';

let h: Harness;
beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: 'Cashier-Pass-1', name: 'Sara' });
  await addUser(h.db, { email: 'gone@example.test', password: 'Gone-Pass-1', isActive: false });
});
afterAll(() => h.close());

const me = (cookie?: string, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { ...(cookie ? { cookie } : {}), ...headers } });
const lastAudit = async () => (await auditRows(h.db)).at(-1);
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
const hs256 = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(TEST_JWT_SECRET));
const inAMinute = () => Math.floor(Date.now() / 1000) + 60;
const bumpVersion = (id: string) => h.db.update(users).set({ tokenVersion: sql`${users.tokenVersion} + 1` }).where(eq(users.id, id));

describe('POST /api/auth/login', () => {
  it("success: Python's body, the mz_token cookie with Python's flags, a LOGIN_SUCCESS row", async () => {
    const ip = freshIp();
    const res = await login(h.app, ADMIN.email, ADMIN.password, ip);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      access_token: expect.any(String),
      token_type: 'bearer',
      user: { id: expect.any(String), email: ADMIN.email, name: 'Store Owner', role: 'ADMIN', is_active: true },
    });
    expect(Object.keys(claimsOf(body.access_token)).sort()).toEqual(['exp', 'role', 'sub', 'ver']);
    expect(res.cookies).toHaveLength(1);
    expect(res.cookies[0]).toMatchObject({ name: 'mz_token', value: body.access_token, maxAge: 28800, path: '/', httpOnly: true, sameSite: 'Lax' });
    expect(res.cookies[0]?.secure).toBeUndefined();
    expect(String(res.headers['set-cookie'])).not.toMatch(/; (Secure|Expires|Domain)/);
    expect(await lastAudit()).toMatchObject({
      eventType: 'LOGIN_SUCCESS',
      userId: body.user.id,
      claimedEmail: ADMIN.email,
      clientIp: ip,
      userAgent: 'lightMyRequest',
      detail: null,
    });
  });

  it('A1: the email is trimmed and lower-cased before the lookup, and audited that way', async () => {
    const res = await login(h.app, '  Owner@Example.TEST ', ADMIN.password);
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe(ADMIN.email);
    expect((await lastAudit())?.claimedEmail).toBe(ADMIN.email);
  });

  it('a wrong password → 401 Invalid credentials and a LOGIN_FAILED row with no user', async () => {
    const res = await login(h.app, 'cashier@example.test', 'Wrong-Pass-1');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Invalid credentials' });
    expect(await lastAudit()).toMatchObject({ eventType: 'LOGIN_FAILED', userId: null, claimedEmail: 'cashier@example.test', detail: 'invalid credentials' });
  });

  it('an unknown email gets the same 401, after one bcrypt check against the dummy hash', async () => {
    const compare = vi.spyOn(bcrypt, 'compare');
    try {
      const res = await login(h.app, 'nobody@example.test', 'Whatever-1');
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ detail: 'Invalid credentials' });
      expect(compare).toHaveBeenCalledTimes(1);
      expect(compare.mock.calls[0]?.[1]).toBe(DUMMY_PASSWORD_HASH);
    } finally {
      compare.mockRestore();
    }
  });

  it('an unknown email takes about as long as a wrong password for a real one', async () => {
    const time = async (email: string): Promise<number> => {
      const t0 = performance.now();
      await login(h.app, email, 'Wrong-Pass-9');
      return performance.now() - t0;
    };
    const known = await time('cashier@example.test');
    const unknown = await time('nobody2@example.test');
    expect(unknown).toBeGreaterThan(known / 3);
  });

  it('a disabled account with the right password → 403 Account disabled, audited with its user', async () => {
    const res = await login(h.app, 'gone@example.test', 'Gone-Pass-1');
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ detail: 'Account disabled' });
    expect(await lastAudit()).toMatchObject({ eventType: 'LOGIN_FAILED', userId: expect.any(String), claimedEmail: 'gone@example.test', detail: 'account disabled' });
  });

  it('a disabled account with a wrong password is a plain 401: the password is checked first', async () => {
    expect((await login(h.app, 'gone@example.test', 'Wrong-Pass-1')).statusCode).toBe(401);
  });

  it("5 logins a minute per address, then slowapi's exact 429 with no rate-limit headers; another address goes on", async () => {
    await freshMinute(h.db);
    const ip = freshIp();
    for (let i = 0; i < 5; i++) expect((await login(h.app, 'rate@example.test', 'Wrong-Pass-1', ip)).statusCode).toBe(401);
    const sixth = await login(h.app, ADMIN.email, ADMIN.password, ip);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json()).toEqual({ error: 'Rate limit exceeded: 5 per 1 minute' });
    expect(Object.keys(sixth.headers).filter((k) => /ratelimit|retry-after/.test(k))).toEqual([]);
    expect((await login(h.app, ADMIN.email, ADMIN.password)).statusCode).toBe(200);
  }, 40_000);

  it('the limit is counted after validation, as slowapi counts it: 422s do not use it up', async () => {
    const ip = freshIp();
    for (let i = 0; i < 6; i++) {
      const res = await h.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'x' }, remoteAddress: ip });
      expect(res.statusCode).toBe(422);
    }
    expect((await login(h.app, ADMIN.email, ADMIN.password, ip)).statusCode).toBe(200);
  });

  it('without TRUST_PROXY, X-Forwarded-For is ignored: one socket address, one bucket', async () => {
    await freshMinute(h.db);
    const ip = freshIp();
    const attempt = (n: number) =>
      h.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'spoof@example.test', password: 'x' },
        headers: { 'x-forwarded-for': `198.51.100.${n}` },
        remoteAddress: ip,
      });
    for (let n = 1; n <= 5; n++) expect((await attempt(n)).statusCode).toBe(401);
    expect((await attempt(6)).statusCode).toBe(429);
    expect((await lastAudit())?.clientIp).toBe(ip);
  }, 40_000);

  it('a locked email → 429 with the lockout detail, even with the right password', async () => {
    await addUser(h.db, { email: 'locked@example.test', password: 'Locked-Pass-1' });
    for (let i = 0; i < 10; i++) expect((await login(h.app, 'locked@example.test', `Guess-${i}`)).statusCode).toBe(401);
    const compare = vi.spyOn(bcrypt, 'compare');
    try {
      const res = await login(h.app, 'locked@example.test', 'Locked-Pass-1');
      expect(res.statusCode).toBe(429);
      expect(res.json()).toEqual({ detail: 'Too many failed login attempts. Try again later.' });
      expect(compare).not.toHaveBeenCalled(); // refused on the email alone, before any bcrypt run
    } finally {
      compare.mockRestore();
    }
  }, 30_000);

  it.each([
    [
      'an empty object',
      {},
      [
        { type: 'missing', loc: ['body', 'email'], msg: 'Field required', input: null },
        { type: 'missing', loc: ['body', 'password'], msg: 'Field required', input: null },
      ],
    ],
    [
      'an address without @',
      { email: 'not-an-email', password: 'x' },
      [
        {
          type: 'value_error',
          loc: ['body', 'email'],
          msg: 'value is not a valid email address: An email address must have an @-sign.',
          input: 'not-an-email',
          ctx: { reason: 'An email address must have an @-sign.' },
        },
      ],
    ],
    [
      'a domain without a period',
      { email: 'a@b', password: 'x' },
      [
        {
          type: 'value_error',
          loc: ['body', 'email'],
          msg: 'value is not a valid email address: The part after the @-sign is not valid. It should have a period.',
          input: 'a@b',
          ctx: { reason: 'The part after the @-sign is not valid. It should have a period.' },
        },
      ],
    ],
    [
      'a password that is not a string',
      { email: 'a@example.test', password: 5 },
      [{ type: 'string_type', loc: ['body', 'password'], msg: 'Input should be a valid string', input: null }],
    ],
    [
      'a list instead of an object',
      [1],
      [{ type: 'model_attributes_type', loc: ['body'], msg: 'Input should be a valid dictionary or object to extract fields from', input: null }],
    ],
  ])('%s → 422 in FastAPI words, never echoing a password or a container', async (_name, payload, detail) => {
    const res = await h.app.inject({ method: 'POST', url: '/api/auth/login', payload: payload as object });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail });
  });

  it('an empty body sent as JSON is "Field required" at body', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: [{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }] });
  });
});

describe('POST /api/auth/login behind a proxy (TRUST_PROXY=true)', () => {
  let p: Harness;
  beforeAll(async () => {
    p = await harness({ TRUST_PROXY: 'true' });
  });
  afterAll(() => p.close());
  const attempt = (headers: Record<string, string>, remoteAddress = '192.0.2.50') =>
    p.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'probe@example.test', password: 'x' }, headers, remoteAddress });

  it('the leftmost X-Forwarded-For entry is the client: its own bucket and its audit address', async () => {
    for (let n = 1; n <= 6; n++) expect((await attempt({ 'x-forwarded-for': `198.51.100.${n}, 10.0.0.1` })).statusCode).toBe(401);
    expect((await auditRows(p.db)).at(-1)?.clientIp).toBe('198.51.100.6');
  }, 20_000);

  it('an entry that is not an address falls back to the socket peer', async () => {
    await attempt({ 'x-forwarded-for': 'unknown' }, '192.0.2.9');
    expect((await auditRows(p.db)).at(-1)?.clientIp).toBe('192.0.2.9');
  });

  it('an IPv6 entry is written in one canonical spelling', async () => {
    await attempt({ 'x-forwarded-for': '2001:DB8:0:0:0:0:0:1' });
    expect((await auditRows(p.db)).at(-1)?.clientIp).toBe('2001:db8::1');
  });
});

describe('the login limit lives in the database', () => {
  it('two app instances on one database share the login limit', async () => {
    await freshMinute(h.db);
    const other = await buildApp({ config: testConfig({ DATABASE_URL: h.url, TRUST_PROXY: 'true' }) });
    const first = await buildApp({ config: testConfig({ DATABASE_URL: h.url, TRUST_PROXY: 'true' }) });
    try {
      const from = `203.0.113.${(Date.now() % 200) + 10}`;
      const attempt = (app: typeof first) =>
        app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'shared@example.test', password: 'x' },
          headers: { 'x-forwarded-for': from },
        });
      for (const app of [first, first, first, other, other]) expect((await attempt(app)).statusCode).toBe(401);
      const sixth = await attempt(first);
      expect(sixth.statusCode).toBe(429);
      expect(sixth.json()).toEqual({ error: 'Rate limit exceeded: 5 per 1 minute' });
    } finally {
      await first.close();
      await other.close();
    }
  }, 90_000);

  it('fails closed: with only the rate-limit store broken, even a correct login answers 500, unchecked and unaudited', async () => {
    const own = await harness();
    const compare = vi.spyOn(bcrypt, 'compare');
    try {
      await own.db.execute(sql`DROP TABLE rate_limit_hits`); // everything else keeps working
      const res = await login(own.app, ADMIN.email, ADMIN.password);
      expect(res.statusCode).toBe(500);
      expect(compare).not.toHaveBeenCalled();
      expect(await auditRows(own.db)).toEqual([]);
    } finally {
      compare.mockRestore();
      await own.close();
    }
  });

  it('the same broken store with skipOnError: true lets the correct login through, so the test above does discriminate', async () => {
    const own = await harness();
    const app = Fastify();
    try {
      await own.db.execute(sql`DROP TABLE rate_limit_hits`);
      await app.register(rateLimit, { global: false, hook: 'preHandler', store: pgRateLimitStore(own.db), skipOnError: true });
      app.post('/t/limited', { config: { rateLimit: { max: 5, timeWindow: 60_000 } } }, async () => ({ ok: true }));
      expect((await app.inject({ method: 'POST', url: '/t/limited' })).statusCode).toBe(200);
      const strict = Fastify();
      await strict.register(rateLimit, { global: false, hook: 'preHandler', store: pgRateLimitStore(own.db), skipOnError: false });
      strict.post('/t/limited', { config: { rateLimit: { max: 5, timeWindow: 60_000 } } }, async () => ({ ok: true }));
      expect((await strict.inject({ method: 'POST', url: '/t/limited' })).statusCode).toBe(500);
      await strict.close();
    } finally {
      await app.close();
      await own.close();
    }
  });
});

describe('production-style cookies', () => {
  it('COOKIE_SECURE, COOKIE_SAMESITE=none and JWT_EXPIRES_MINUTES reach the session cookie', async () => {
    const p = await harness({ COOKIE_SECURE: 'true', COOKIE_SAMESITE: 'none', JWT_EXPIRES_MINUTES: '60' });
    try {
      const res = await login(p.app, ADMIN.email, ADMIN.password);
      expect(res.cookies[0]).toMatchObject({ name: 'mz_token', secure: true, sameSite: 'None', maxAge: 3600, httpOnly: true, path: '/' });
    } finally {
      await p.close();
    }
  });
});

describe('audit writes on login are best effort, as in Python (but the failed-login count)', () => {
  it("a broken audit chain does not change a login's answer", async () => {
    const p = await harness();
    try {
      await p.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
        await tx.execute(sql`DELETE FROM auth_audit_chain_head`);
      });
      expect((await login(p.app, ADMIN.email, ADMIN.password)).statusCode).toBe(200);
      // the failed-login count is the exception: it fails closed (F3), see auth-hardening.test.ts
      expect((await login(p.app, ADMIN.email, 'Wrong-Pass-1')).statusCode).toBe(500);
      expect(await auditRows(p.db)).toEqual([]);
    } finally {
      await p.close();
    }
  });
});

describe('GET /api/auth/me', () => {
  it("a session cookie gives Python's UserOut", async () => {
    const cookie = sessionOf(await login(h.app, 'cashier@example.test', 'Cashier-Pass-1'));
    const res = await me(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: expect.any(String), email: 'cashier@example.test', name: 'Sara', role: 'CASHIER', is_active: true });
  });

  it('a Bearer header wins over the cookie; another Authorization scheme falls back to the cookie', async () => {
    const admin = sessionOf(await login(h.app, ADMIN.email, ADMIN.password));
    const cashierToken = (await login(h.app, 'cashier@example.test', 'Cashier-Pass-1')).json().access_token as string;
    expect((await me(admin, { authorization: `Bearer ${cashierToken}` })).json().email).toBe('cashier@example.test');
    expect((await me(admin, { authorization: `bearer ${cashierToken}` })).json().email).toBe('cashier@example.test');
    expect((await me(admin, { authorization: `Basic ${cashierToken}` })).json().email).toBe(ADMIN.email);
  });

  it.each([
    ['no token', undefined, {}, 'Not authenticated'],
    ['an empty cookie', 'mz_token=', {}, 'Not authenticated'],
    ['a malformed cookie', 'mz_token=not-a-token', {}, 'Invalid token'],
    ['a malformed Bearer token', undefined, { authorization: 'Bearer not-a-token' }, 'Invalid token'],
  ])('%s → 401', async (_name, cookie, headers, detail) => {
    const res = await me(cookie, headers);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail });
  });

  it('a user disabled after signing in → 401 User not found or inactive, at once', async () => {
    const u = await addUser(h.db, { email: 'leaver@example.test', password: 'Leaver-Pass-1' });
    const cookie = sessionOf(await login(h.app, u.email, 'Leaver-Pass-1'));
    await h.db.update(users).set({ isActive: false }).where(eq(users.id, u.id));
    const res = await me(cookie);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'User not found or inactive' });
  });

  it('a valid token for no user → 401 User not found or inactive', async () => {
    const res = await me(`mz_token=${await hs256({ sub: 'nobody', exp: inAMinute(), role: 'ADMIN', ver: 0 })}`);
    expect(res.json()).toEqual({ detail: 'User not found or inactive' });
  });

  it('a token from before a revocation → 401 Session expired', async () => {
    const u = await addUser(h.db, { email: 'revoked@example.test', password: 'Revoked-Pass-1' });
    const cookie = sessionOf(await login(h.app, u.email, 'Revoked-Pass-1'));
    await bumpVersion(u.id);
    expect((await me(cookie)).json()).toEqual({ detail: 'Session expired' });
  });

  it('a token without ver counts as version 0, so it works until the first revocation', async () => {
    const u = await addUser(h.db, { email: 'old-token@example.test', password: 'Old-Token-1' });
    const cookie = `mz_token=${await hs256({ sub: u.id, exp: inAMinute(), role: 'CASHIER' })}`;
    expect((await me(cookie)).statusCode).toBe(200);
    await bumpVersion(u.id);
    expect((await me(cookie)).json()).toEqual({ detail: 'Session expired' });
  });

  it('an expired token → 401 Invalid token', async () => {
    const res = await me(`mz_token=${await hs256({ sub: 'x', exp: Math.floor(Date.now() / 1000) - 1, ver: 0 })}`);
    expect(res.json()).toEqual({ detail: 'Invalid token' });
  });
});

describe('POST /api/auth/logout', () => {
  const logout = (headers: Record<string, string> = {}) => h.app.inject({ method: 'POST', url: '/api/auth/logout', headers });
  const expectCleared = (res: Awaited<ReturnType<typeof logout>>) => {
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const set = String(res.headers['set-cookie']);
    expect(set).toMatch(/^mz_token=;/);
    for (const part of ['Max-Age=0', 'Path=/', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'SameSite=Lax']) expect(set).toContain(part);
    expect(set).not.toMatch(/HttpOnly|Secure/);
  };

  it('logout with content-type json and an empty body → 204 and the cookie cleared', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { 'content-type': 'application/json' }, payload: '' });
    expectCleared(res);
  });

  it('with a live session: 204, the cookie cleared as Starlette clears it, one LOGOUT row naming the user (A3)', async () => {
    const u = await addUser(h.db, { email: 'leaving@example.test', password: 'Leaving-Pass-1' });
    const cookie = sessionOf(await login(h.app, u.email, 'Leaving-Pass-1'));
    const before = (await auditRows(h.db)).length;
    expectCleared(await logout({ cookie }));
    const rows = await auditRows(h.db);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({ eventType: 'LOGOUT', userId: u.id, claimedEmail: null, detail: null });
  });

  it('logging out ends this device only: the same token still works elsewhere, as in Python', async () => {
    const cookie = sessionOf(await login(h.app, 'cashier@example.test', 'Cashier-Pass-1'));
    await logout({ cookie });
    expect((await me(cookie)).statusCode).toBe(200);
  });

  it.each([
    ['no session', {}],
    ['a forged token', { cookie: 'mz_token=not-a-token' }],
    ["the frontend's empty JSON body", { 'content-type': 'application/json' }],
  ])('%s: 204 and the cookie cleared, but no audit row (A3)', async (_name, headers) => {
    const before = (await auditRows(h.db)).length;
    expectCleared(await logout(headers));
    expect(await auditRows(h.db)).toHaveLength(before);
  });

  it('a database that is down still gets 204 and the cleared cookie', async () => {
    const down = await buildApp({ config: testConfig() }); // its database URL points nowhere
    try {
      const token = await hs256({ sub: 'x', exp: inAMinute(), role: 'ADMIN', ver: 0 });
      expectCleared(await down.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: `mz_token=${token}` } }));
    } finally {
      await down.close();
    }
  });

  it('a failing LOGOUT audit write is logged, never the answer', async () => {
    const p = await harness();
    try {
      const cookie = sessionOf(await login(p.app, ADMIN.email, ADMIN.password));
      await p.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
        await tx.execute(sql`DELETE FROM auth_audit_chain_head`);
      });
      const before = (await auditRows(p.db)).length;
      expectCleared(await p.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } }));
      expect(await auditRows(p.db)).toHaveLength(before);
    } finally {
      await p.close();
    }
  });

  it('a revoked session writes no row either', async () => {
    const u = await addUser(h.db, { email: 'stale@example.test', password: 'Stale-Pass-1' });
    const cookie = sessionOf(await login(h.app, u.email, 'Stale-Pass-1'));
    await bumpVersion(u.id);
    const before = (await auditRows(h.db)).length;
    expectCleared(await logout({ cookie }));
    expect(await auditRows(h.db)).toHaveLength(before);
  });
});

describe('POST /api/auth/change-password', () => {
  const change = (cookie: string | undefined, payload: object, remoteAddress = freshIp()) =>
    h.app.inject({ method: 'POST', url: '/api/auth/change-password', payload, headers: cookie ? { cookie } : {}, remoteAddress });
  async function signedInAs(email: string) {
    const u = await addUser(h.db, { email, password: 'Old-Pass-2026' });
    return { u, cookie: sessionOf(await login(h.app, email, 'Old-Pass-2026')) };
  }
  const hashOf = async (id: string) => (await h.db.select().from(users).where(eq(users.id, id)))[0]?.passwordHash;

  it('a wrong current password → 400 and nothing changes', async () => {
    const { u, cookie } = await signedInAs('wrong-current@example.test');
    const before = await hashOf(u.id);
    const res = await change(cookie, { current_password: 'Not-It-2026', new_password: 'New-Pass-2026' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'Current password is incorrect' });
    expect(await hashOf(u.id)).toBe(before);
    expect((await me(cookie)).statusCode).toBe(200);
  });

  it('success: the login shape, a fresh cookie, every older token refused, a PASSWORD_CHANGED row', async () => {
    const { u, cookie } = await signedInAs('changer@example.test');
    const otherDevice = sessionOf(await login(h.app, u.email, 'Old-Pass-2026'));
    const res = await change(cookie, { current_password: 'Old-Pass-2026', new_password: 'New-Pass-2026' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      access_token: expect.any(String),
      token_type: 'bearer',
      user: { id: u.id, email: u.email, name: 'Test User', role: 'CASHIER', is_active: true },
    });
    expect(claimsOf(res.json().access_token).ver).toBe(1);
    expect(res.cookies[0]).toMatchObject({ name: 'mz_token', httpOnly: true, maxAge: 28800, path: '/' });
    expect(await lastAudit()).toMatchObject({ eventType: 'PASSWORD_CHANGED', userId: u.id, claimedEmail: u.email });
    for (const old of [cookie, otherDevice]) expect((await me(old)).json()).toEqual({ detail: 'Session expired' });
    expect((await me(sessionOf(res))).statusCode).toBe(200);
    expect((await login(h.app, u.email, 'Old-Pass-2026')).statusCode).toBe(401);
    expect((await login(h.app, u.email, 'New-Pass-2026')).statusCode).toBe(200);
  }, 20_000);

  it("a new password over 72 bytes → 422 with Python's message; nothing changes", async () => {
    const { u, cookie } = await signedInAs('long@example.test');
    const before = await hashOf(u.id);
    const res = await change(cookie, { current_password: 'Old-Pass-2026', new_password: 'é'.repeat(37) });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      detail: 'Password is too long: it is 74 bytes and the limit is 72 bytes (accented and non-Latin characters count as more than one).',
    });
    expect(await hashOf(u.id)).toBe(before);
  });

  it('a new password under 8 characters → 422 string_too_short, the input never echoed; characters, not UTF-16 units', async () => {
    const { cookie } = await signedInAs('short@example.test');
    const detail = [{ type: 'string_too_short', loc: ['body', 'new_password'], msg: 'String should have at least 8 characters', input: null, ctx: { min_length: 8 } }];
    for (const new_password of ['short', '😀😀😀😀']) {
      const res = await change(cookie, { current_password: 'Old-Pass-2026', new_password });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail });
    }
  });

  it('without a session → 401 before the body is looked at, as in FastAPI', async () => {
    const res = await change(undefined, { new_password: 'x' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Not authenticated' });
  });

  it('A10: 5 tries a minute per account, from any address, then 429', async () => {
    const { cookie } = await signedInAs('guesser@example.test');
    await freshMinute(h.db);
    // the 5th wrong guess would end this session (L3), so the fifth call is a right current password with a 74-byte new one: a 422 that still counts
    for (let i = 0; i < 4; i++) {
      expect((await change(cookie, { current_password: `Guess-${i}-2026`, new_password: 'New-Pass-2026' })).statusCode).toBe(400);
    }
    expect((await change(cookie, { current_password: 'Old-Pass-2026', new_password: 'é'.repeat(37) })).statusCode).toBe(422);
    const sixth = await change(cookie, { current_password: 'Old-Pass-2026', new_password: 'New-Pass-2026' });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json()).toEqual({ error: 'Rate limit exceeded: 5 per 1 minute' });
  }, 40_000);
});
