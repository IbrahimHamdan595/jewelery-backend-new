import { eq, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { users } from '../../../src/db/schema.js';
import { ADMIN, addUser, harness, login, sessionOf, testConfig, TEST_JWT_SECRET, type Harness } from '../../helpers/app.js';

const tokenFor = (id: string) =>
  new SignJWT({ sub: id, role: 'CASHIER', ver: 0 }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode(TEST_JWT_SECRET));
const change = (app: Harness['app'], cookie: string, new_password: string, current_password = 'Old-Pass-2026') =>
  app.inject({ method: 'POST', url: '/api/auth/change-password', headers: { cookie }, payload: { current_password, new_password } });

describe('the edges of the auth routes', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  it('a new password of exactly 8 characters is accepted, and so is one of 8 code points', async () => {
    const u = await addUser(h.db, { email: 'eight@example.test', password: 'Old-Pass-2026' });
    let cookie = sessionOf(await login(h.app, u.email, 'Old-Pass-2026'));
    let current = 'Old-Pass-2026';
    for (const next of ['12345678', '😀😀😀😀😀😀😀😀']) {
      const res = await change(h.app, cookie, next, current);
      expect(res.statusCode).toBe(200);
      cookie = sessionOf(res);
      current = next;
    }
  }, 20_000);

  it('a change-password whose user is deleted while it waits for the row lock is 401, not a crash', async () => {
    const u = await addUser(h.db, { email: 'vanish@example.test', password: 'Old-Pass-2026' });
    const cookie = `mz_token=${await tokenFor(u.id)}`;
    let locked!: () => void;
    let release!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const mayRelease = new Promise<void>((r) => (release = r));
    const holder = h.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM users WHERE id = ${u.id} FOR UPDATE`);
      locked();
      await mayRelease;
      await tx.delete(users).where(eq(users.id, u.id));
    });
    await isLocked;
    const pending = change(h.app, cookie, 'New-Pass-2026');
    await vi.waitFor(async () => {
      const { rows } = await h.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`);
      expect(rows[0]?.n).toBeGreaterThan(0);
    });
    release();
    await holder;
    const res = await pending;
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'User not found or inactive' });
  });
});

describe('a broken database at logout and at shutdown', () => {
  it('a failed audit write is logged with its error, and the login still answers', async () => {
    const h = await harness();
    const logged = vi.fn();
    h.app.addHook('onRequest', async (req) => {
      req.log.error = logged as never;
    });
    await h.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
      await tx.execute(sql`ALTER TABLE auth_audit_chain_head RENAME TO auth_audit_chain_head_x`);
    });
    try {
      expect((await login(h.app, ADMIN.email, ADMIN.password)).statusCode).toBe(200);
      expect(logged).toHaveBeenCalledWith({ err: expect.any(Error) }, 'auth audit write failed');
    } finally {
      await h.close();
    }
  });

  it('a session lookup that fails is logged with its error; the cookie is cleared all the same', async () => {
    const h = await harness();
    try {
      const u = await addUser(h.db, { email: 'lookup@example.test', password: 'Old-Pass-2026' });
      const cookie = `mz_token=${await tokenFor(u.id)}`;
      const logged = vi.fn();
      h.app.addHook('onRequest', async (req) => {
        req.log.error = logged as never;
      });
      await h.db.execute(sql`ALTER TABLE users RENAME TO users_x`);
      try {
        const res = await h.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
        expect(res.statusCode).toBe(204);
        expect(String(res.headers['set-cookie'])).toMatch(/mz_token=;/);
      } finally {
        await h.db.execute(sql`ALTER TABLE users_x RENAME TO users`);
      }
      expect(logged).toHaveBeenCalledWith({ err: expect.any(Error) }, 'logout session lookup failed');
    } finally {
      await h.close();
    }
  });

  it('the app decorates every request with a null user, and closing the app closes its connections', async () => {
    const h = await harness();
    try {
      const other = await buildApp({ config: testConfig({ DATABASE_URL: h.url }) });
      expect(other.hasRequestDecorator('user')).toBe(true);
      const conns = async () =>
        (await h.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()`)).rows[0]!.n;
      const before = await conns();
      await login(other, ADMIN.email, 'wrong-password-1');
      expect(await conns()).toBeGreaterThan(before);
      await other.close();
      await vi.waitFor(async () => expect(await conns()).toBe(before), { timeout: 3000 });
    } finally {
      await h.close();
    }
  });
});
