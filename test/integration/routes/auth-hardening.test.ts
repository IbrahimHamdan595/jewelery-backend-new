import { DrizzleQueryError, sql } from 'drizzle-orm';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { appendAuthEvent, AUTH_EVENT } from '../../../src/core/auth-audit.js';
import * as password from '../../../src/core/password.js';
import { ADMIN, addUser, auditRows, freshMinute, harness, login, sessionOf, testConfig, type Harness } from '../../helpers/app.js';

// The Phase 2 fix wave (F1-F9): each test names the behaviour one review finding asked for.

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(() => h.close());

const wrong = (email: string, remoteAddress: string) => login(h.app, email, 'Wrong-Pass-1', remoteAddress);
const lastAudit = async () => (await auditRows(h.db)).at(-1);

describe('F1: the login limit is keyed on the client network', () => {
  it('addresses in one IPv6 /64 share one bucket of 5', async () => {
    await freshMinute(h.db);
    for (const a of ['1', '2', '3', '4', '5']) expect((await wrong('f1a@example.test', `2001:db8:1:2::${a}`)).statusCode).toBe(401);
    expect((await wrong('f1a@example.test', '2001:db8:1:2:9::9')).statusCode).toBe(429);
    expect((await wrong('f1a@example.test', '2001:db8:1:3::1')).statusCode).toBe(401); // the next /64 is another client
  }, 40_000);

  it('::ffff:a.b.c.d and a.b.c.d share one bucket', async () => {
    await freshMinute(h.db);
    for (const a of ['::ffff:198.18.0.7', '198.18.0.7', '::ffff:198.18.0.7', '198.18.0.7', '::ffff:198.18.0.7'])
      expect((await wrong('f1b@example.test', a)).statusCode).toBe(401);
    expect((await wrong('f1b@example.test', '198.18.0.7')).statusCode).toBe(429);
  }, 40_000);
});

describe('F2: the lock is checked again after the password check', () => {
  it('a lock written while bcrypt runs refuses even the correct password, with no cookie', async () => {
    await addUser(h.db, { email: 'f2@example.test', password: 'F2-Pass-2026' });
    const real = password.verifyPassword;
    const spy = vi.spyOn(password, 'verifyPassword').mockImplementation(async (...args) => {
      await h.db.transaction((tx) =>
        appendAuthEvent(tx, { eventType: AUTH_EVENT.ACCOUNT_LOCKED, userId: null, claimedEmail: 'f2@example.test', clientIp: null, userAgent: null, detail: 'raced' }),
      );
      return real(...args);
    });
    try {
      const res = await login(h.app, 'f2@example.test', 'F2-Pass-2026');
      expect(res.statusCode).toBe(429);
      expect(res.json()).toEqual({ detail: 'Too many failed login attempts. Try again later.' });
      expect(res.headers['set-cookie']).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('F3: a failed login whose count cannot be written fails closed', () => {
  it('answers 500, not 401', async () => {
    const p = await harness();
    try {
      await p.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
        await tx.execute(sql`DELETE FROM auth_audit_chain_head`);
      });
      const res = await login(p.app, ADMIN.email, 'Wrong-Pass-1');
      expect(res.statusCode).toBe(500);
      expect(res.body).toBe('Internal Server Error');
    } finally {
      await p.close();
    }
  });
});

describe('F4: the stored User-Agent is capped', () => {
  it('a 2,000-character User-Agent is stored as its first 512', async () => {
    const ua = 'u'.repeat(2000);
    await h.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: ADMIN.email, password: ADMIN.password },
      headers: { 'user-agent': ua },
      remoteAddress: '198.18.1.1',
    });
    expect((await lastAudit())?.userAgent).toBe(ua.slice(0, 512));
  });
});

describe('F5: logout under SameSite=None', () => {
  it('clears the cookie with SameSite=None and Secure, or browsers keep the old one', async () => {
    const p = await harness({ COOKIE_SECURE: 'true', COOKIE_SAMESITE: 'none' });
    try {
      const res = await p.app.inject({ method: 'POST', url: '/api/auth/logout' });
      expect(res.statusCode).toBe(204);
      const set = String(res.headers['set-cookie']);
      expect(set).toContain('SameSite=None');
      expect(set).toContain('Secure');
      expect(set).toContain('Max-Age=0');
    } finally {
      await p.close();
    }
  });
});

describe('F7: TRUST_PROXY as a hop count', () => {
  const via = async (tp: string) => {
    const p = await harness({ TRUST_PROXY: tp });
    try {
      await p.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'hop@example.test', password: 'x' },
        headers: { 'x-forwarded-for': '9.9.9.9, 8.8.8.8' },
        remoteAddress: '127.0.0.1',
      });
      return (await auditRows(p.db)).at(-1)?.clientIp;
    } finally {
      await p.close();
    }
  };

  it('1 trusts the nearest hop only: the address it saw, not the leftmost entry a client can forge', async () => {
    expect(await via('1')).toBe('8.8.8.8');
  });

  it('2 trusts two hops', async () => {
    expect(await via('2')).toBe('9.9.9.9');
  });
});

describe('F8: input caps', () => {
  const email = (n: number) => `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(n - 64 - 1 - 63 - 1 - 63 - 1)}`;

  it('an email of 255 characters is the same 422 as an invalid email; 254 is read', async () => {
    const long = await login(h.app, email(255), 'x');
    expect(long.statusCode).toBe(422);
    expect(long.json().detail[0]).toMatchObject({
      type: 'value_error',
      loc: ['body', 'email'],
      msg: 'value is not a valid email address: The email address is too long.',
      ctx: { reason: 'The email address is too long.' },
    });
    expect([401, 429]).toContain((await login(h.app, email(254), 'x')).statusCode);
  });

  it('a NUL in the new password is a 422, never the 500 of the hasher', async () => {
    await addUser(h.db, { email: 'f8@example.test', password: 'Old-Pass-2026' });
    const cookie = sessionOf(await login(h.app, 'f8@example.test', 'Old-Pass-2026'));
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie },
      payload: { current_password: 'Old-Pass-2026', new_password: 'New-Pass\u00002026' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({
      type: 'value_error',
      loc: ['body', 'new_password'],
      msg: 'Value error, password must not contain NUL characters',
    });
  });
});

describe('change-password when the row vanishes under the update', () => {
  it('answers the 401 of an inactive user, not a 500', async () => {
    const u = await addUser(h.db, { email: 'gone@example.test', password: 'Old-Pass-2026' });
    const cookie = sessionOf(await login(h.app, 'gone@example.test', 'Old-Pass-2026'));
    // a trigger that swallows the UPDATE makes RETURNING empty, as a concurrent delete would
    await h.db.execute(sql.raw(`create function skip_gone() returns trigger language plpgsql as $$ begin return null; end $$`));
    await h.db.execute(sql.raw(`create trigger skip_gone before update on users for each row when (old.id = '${u.id}') execute function skip_gone()`));
    try {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie },
        payload: { current_password: 'Old-Pass-2026', new_password: 'New-Pass-2026' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ detail: 'User not found or inactive' });
    } finally {
      await h.db.execute(sql.raw('drop trigger skip_gone on users'));
      await h.db.execute(sql.raw('drop function skip_gone()'));
    }
  });
});

describe('F9: logs never carry query parameters', () => {
  it('a Drizzle query error is logged with its query and cause, without its params', async () => {
    let out = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const app = await buildApp({ config: testConfig({ DATABASE_URL: h.url, ENVIRONMENT: 'development', LOG_LEVEL: 'error' }), logStream });
    app.get('/boom', async () => {
      throw new DrizzleQueryError('select * from users where password_hash = $1', ['$2b$12$abcdefghijklmnopqrstuv'], new Error('pg went away'));
    });
    try {
      expect((await app.inject({ method: 'GET', url: '/boom' })).statusCode).toBe(500);
    } finally {
      await app.close();
    }
    expect(out).toContain('select * from users where password_hash = $1');
    expect(out).toContain('pg went away');
    expect(out).not.toContain('$2b$');
    expect(out).not.toContain('params');
  });
});

describe('login email: where the route answers differently from Python (planned difference)', () => {
  it.each([
    ['a@b.c', '198.18.2.1', 422], // Zod refuses a one-letter top-level domain; Python reaches the lookup and answers 401
    ['ü@example.com', '198.18.2.2', 422], // a Unicode local part: Zod refuses, email-validator accepts
    ['x@host.local', '198.18.2.3', 401], // a special-use domain: email-validator refuses it with 422, Node reads it (local accounts)
  ])('%s → %i', async (email, remoteAddress, status) => {
    expect((await login(h.app, email, 'Wrong-Pass-1', remoteAddress)).statusCode).toBe(status);
  });
});
