import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { verifyAuthAuditChain } from '../../../src/core/auth-audit.js';
import { CHANGE_PASSWORD_MAX_FAILURES as MAX, recordChangePasswordFailure, WINDOW_MS } from '../../../src/core/login-lockout.js';
import { users } from '../../../src/db/schema.js';
import { addUser, adminCookie, auditRows, harness, login, sessionOf, type Harness } from '../../helpers/app.js';

// L3: a wrong current password is recorded, and the 5th within 15 minutes ends the user's sessions.
let h: Harness;
const PW = 'Current-Pass-1';
const ENDED = 'session ended after 5 wrong current passwords';
const WRONG = 'wrong current password';

beforeAll(async () => {
  h = await harness();
});
afterAll(() => h.close());

const signIn = async (email: string) => sessionOf(await login(h.app, email, PW));
const change = (cookie: string, current: string) =>
  h.app.inject({ method: 'POST', url: '/api/auth/change-password', headers: { cookie }, payload: { current_password: current, new_password: 'Brand-New-Pass-2' } });
const me = (cookie: string) => h.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
const failures = async (email: string) => (await auditRows(h.db)).filter((r) => r.eventType === 'PASSWORD_CHANGE_FAILED' && r.claimedEmail === email);
const version = async (id: string) => (await h.db.select().from(users).where(eq(users.id, id)))[0]!.tokenVersion;
// the failure as the route writes it, but without the 5-a-minute limiter
const guess = (u: { id: string; email: string }, now?: number) =>
  h.db.transaction((tx) => recordChangePasswordFailure(tx, u, { claimedEmail: u.email, clientIp: '203.0.113.5', userAgent: 'ua' }, now));

describe('change-password limit (L3)', () => {
  it('a wrong current password answers 400 as before and writes one PASSWORD_CHANGE_FAILED row', async () => {
    const u = await addUser(h.db, { email: 'cp-one@example.test', password: PW });
    const cookie = await signIn(u.email);
    const res = await change(cookie, 'not-the-password');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'Current password is incorrect' });
    const rows = await failures(u.email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: u.id, detail: WRONG });
    expect(rows[0]!.clientIp).not.toBeNull();
    expect(await version(u.id)).toBe(0);
    expect((await me(cookie)).statusCode).toBe(200);
  });

  it('the 5th ends the session: that cookie gets 401 Session expired, and the unchanged password signs in again', async () => {
    const u = await addUser(h.db, { email: 'cp-five@example.test', password: PW });
    const cookie = await signIn(u.email);
    for (let i = 0; i < MAX; i++) expect((await change(cookie, 'nope-nope-nope')).statusCode).toBe(400);
    expect((await failures(u.email)).map((r) => r.detail)).toEqual([WRONG, WRONG, WRONG, WRONG, ENDED]);
    expect(await version(u.id)).toBe(1);
    const res = await me(cookie);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Session expired' });
    expect((await login(h.app, u.email, PW)).statusCode).toBe(200);
  }, 40_000);

  it('a 6th within the window ends the new session too', async () => {
    const u = await addUser(h.db, { email: 'cp-six@example.test', password: PW });
    for (let i = 0; i < MAX; i++) await guess(u);
    expect(await version(u.id)).toBe(1);
    const cookie = await signIn(u.email);
    expect((await me(cookie)).statusCode).toBe(200);
    expect((await change(cookie, 'nope-nope-nope')).statusCode).toBe(400);
    expect((await me(cookie)).statusCode).toBe(401);
    expect(await version(u.id)).toBe(2);
    expect((await failures(u.email)).at(-1)!.detail).toBe(ENDED);
  });

  it('4 failures then a correct change → 200 and no session ended', async () => {
    const u = await addUser(h.db, { email: 'cp-four@example.test', password: PW });
    const cookie = await signIn(u.email);
    for (let i = 0; i < MAX - 1; i++) await guess(u);
    const res = await change(cookie, PW);
    expect(res.statusCode).toBe(200);
    expect((await failures(u.email)).map((r) => r.detail)).toEqual([WRONG, WRONG, WRONG, WRONG]);
    expect(await version(u.id)).toBe(1); // the change's own bump only
    expect((await me(sessionOf(res))).statusCode).toBe(200);
  });

  it('failures older than 15 minutes do not count', async () => {
    const u = await addUser(h.db, { email: 'cp-old@example.test', password: PW });
    for (let i = 0; i < MAX - 1; i++) await guess(u);
    await guess(u, Date.now() + WINDOW_MS + 60_000);
    expect((await failures(u.email)).map((r) => r.detail)).toEqual([WRONG, WRONG, WRONG, WRONG, WRONG]);
    expect(await version(u.id)).toBe(0);
  });

  it('racing guesses are counted one after another: the 5th of five at once ends the session', async () => {
    const u = await addUser(h.db, { email: 'cp-race@example.test', password: PW });
    await Promise.all(Array.from({ length: MAX }, () => guess(u)));
    expect((await failures(u.email)).map((r) => r.detail).filter((d) => d === ENDED)).toHaveLength(1);
    expect(await version(u.id)).toBe(1);
  });

  it('a guess queued behind the 5th wrong one sees the ended session: 401, the password unchanged, one ended row', async () => {
    const u = await addUser(h.db, { email: 'cp-flight@example.test', password: PW });
    const cookie = await signIn(u.email);
    for (let i = 0; i < MAX - 1; i++) await guess(u);
    const waiting = async (n: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await h.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
          expect(rows[0]!.n).toBeGreaterThanOrEqual(n);
        },
        { timeout: 10_000, interval: 25 },
      );
    let release!: () => void;
    let held!: () => void;
    const mayRelease = new Promise<void>((r) => (release = r));
    const isHeld = new Promise<void>((r) => (held = r));
    const holder = h.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM users WHERE id = ${u.id} FOR NO KEY UPDATE`);
      held();
      await mayRelease;
    });
    await isHeld;
    const fifth = change(cookie, 'nope-nope-nope');
    await waiting(1);
    const correct = change(cookie, PW); // queued on the lock after the 5th wrong guess
    await waiting(2);
    release();
    await holder;
    const [wrong, right] = await Promise.all([fifth, correct]);
    expect(wrong.statusCode).toBe(400);
    expect(right.statusCode).toBe(401);
    expect(right.json()).toEqual({ detail: 'Session expired' });
    expect((await failures(u.email)).filter((r) => r.detail === ENDED)).toHaveLength(1);
    expect(await version(u.id)).toBe(1);
    expect((await login(h.app, u.email, PW)).statusCode).toBe(200); // the old password still signs in
    expect((await login(h.app, u.email, 'Brand-New-Pass-2')).statusCode).toBe(401);
    expect((await verifyAuthAuditChain(h.db)).status).toBe('intact');
  });

  it('a force-logout followed by an in-flight change-password answers 401', async () => {
    const u = await addUser(h.db, { email: 'cp-forced@example.test', password: PW });
    const cookie = await signIn(u.email);
    const admin = await adminCookie(h.app);
    const out = await h.app.inject({ method: 'POST', url: `/api/staff/${u.id}/force-logout`, headers: { cookie: admin } });
    expect(out.statusCode).toBe(204);
    const res = await change(cookie, PW);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Session expired' });
    expect(await version(u.id)).toBe(1);
    expect((await login(h.app, u.email, PW)).statusCode).toBe(200);
  });

  it('a failure that cannot be written answers 500, not 400', async () => {
    const p = await harness();
    try {
      await addUser(p.db, { email: 'cp-down@example.test', password: PW });
      const cookie = sessionOf(await login(p.app, 'cp-down@example.test', PW));
      await p.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
        await tx.execute(sql`DELETE FROM auth_audit_chain_head`);
      });
      const res = await p.app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie },
        payload: { current_password: 'nope-nope-nope', new_password: 'Brand-New-Pass-2' },
      });
      expect(res.statusCode).toBe(500);
    } finally {
      await p.close();
    }
  });

  it('verifyAuthAuditChain is intact after all of it', async () => {
    expect((await verifyAuthAuditChain(h.db)).status).toBe('intact');
  });
});
