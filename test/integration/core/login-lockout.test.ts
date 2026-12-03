import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAuthEvent } from '../../../src/core/auth-audit.js';
import { isLocked, recordFailedLogin, recordUnlock } from '../../../src/core/login-lockout.js';
import type { Db } from '../../../src/db/client.js';
import { authAuditLog } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'a@example.test', password: 'correct-horse-1' });
});
afterAll(() => t.close());

const MINUTE = 60_000;
const who = (email: string) => ({ claimedEmail: email, clientIp: '203.0.113.9', userAgent: 'ua' });
const fail = (email: string, now?: number) => db.transaction((tx) => recordFailedLogin(tx, who(email), now));
const failTimes = async (email: string, n: number) => {
  for (let i = 0; i < n; i++) await fail(email);
};
const write = (email: string, eventType: string) => db.transaction((tx) => appendAuthEvent(tx, { ...who(email), eventType, userId: null }));
const events = async (email: string) =>
  (await db.select({ e: authAuditLog.eventType }).from(authAuditLog).where(eq(authAuditLog.claimedEmail, email)).orderBy(authAuditLog.occurredAt)).map(
    (r) => r.e,
  );
const locks = async (email: string) => (await events(email)).filter((e) => e === 'ACCOUNT_LOCKED').length;

describe('login lockout', () => {
  it('nine failures do not lock; the tenth writes ACCOUNT_LOCKED and locks', async () => {
    const e = 'ten@example.test';
    await failTimes(e, 9);
    expect(await isLocked(db, e)).toBe(false);
    await fail(e);
    expect(await isLocked(db, e)).toBe(true);
    expect(await events(e)).toEqual([...Array<string>(10).fill('LOGIN_FAILED'), 'ACCOUNT_LOCKED']);
    const [lock] = await db
      .select()
      .from(authAuditLog)
      .where(and(eq(authAuditLog.claimedEmail, e), eq(authAuditLog.eventType, 'ACCOUNT_LOCKED')));
    expect(lock).toMatchObject({ userId: null, clientIp: '203.0.113.9', userAgent: 'ua', detail: '10 consecutive failed logins; locked for 15 minutes' });
  });

  it('the lock holds for 15 minutes from the attempt that set it', async () => {
    const e = 'expiry@example.test';
    await failTimes(e, 10);
    expect(await isLocked(db, e, Date.now() + 14 * MINUTE)).toBe(true);
    expect(await isLocked(db, e, Date.now() + 16 * MINUTE)).toBe(false);
  });

  it('the lock resets the count: nine more failures do not lock again, the tenth does', async () => {
    const e = 'again@example.test';
    await failTimes(e, 10);
    await failTimes(e, 9);
    expect(await locks(e)).toBe(1);
    await fail(e);
    expect(await locks(e)).toBe(2);
  });

  it('a successful login resets the count', async () => {
    const e = 'success@example.test';
    await failTimes(e, 9);
    await write(e, 'LOGIN_SUCCESS');
    await failTimes(e, 9);
    expect(await isLocked(db, e)).toBe(false);
    await fail(e);
    expect(await isLocked(db, e)).toBe(true);
  });

  it('an unlock after the lock releases it and resets the count; it does not release a later lock', async () => {
    const e = 'unlock@example.test';
    await failTimes(e, 10);
    await write(e, 'ACCOUNT_UNLOCKED');
    expect(await isLocked(db, e)).toBe(false);
    await failTimes(e, 9);
    expect(await isLocked(db, e)).toBe(false);
    await fail(e);
    expect(await isLocked(db, e)).toBe(true);
  });

  it('failures older than the 15-minute window are not counted', async () => {
    const e = 'window@example.test';
    await failTimes(e, 9);
    await fail(e, Date.now() + 16 * MINUTE); // counted 16 minutes on: the nine before it are outside the window
    expect(await locks(e)).toBe(0);
  });

  it('racing failures lock exactly once', async () => {
    const e = 'race@example.test';
    await Promise.all(Array.from({ length: 15 }, () => fail(e)));
    expect((await events(e)).filter((x) => x === 'LOGIN_FAILED')).toHaveLength(15);
    expect(await locks(e)).toBe(1);
  });

  it('a success after the lock does not release it', async () => {
    const e = 'lsf@example.test';
    await failTimes(e, 10);
    await write(e, 'LOGIN_SUCCESS');
    await failTimes(e, 2);
    expect(await isLocked(db, e)).toBe(true);
  });
});

describe('recordUnlock', () => {
  it('writes ACCOUNT_UNLOCKED naming the target and the admin, and releases a lock', async () => {
    const e = 'unlock-core@example.test';
    await failTimes(e, 10);
    expect(await isLocked(db, e)).toBe(true);
    await db.transaction((tx) => recordUnlock(tx, { id: 'target-id', email: e }, 'admin-id', { clientIp: '203.0.113.7', userAgent: 'ua2' }));
    expect(await isLocked(db, e)).toBe(false);
    const [row] = await db
      .select()
      .from(authAuditLog)
      .where(and(eq(authAuditLog.claimedEmail, e), eq(authAuditLog.eventType, 'ACCOUNT_UNLOCKED')));
    expect(row).toMatchObject({ userId: 'target-id', claimedEmail: e, clientIp: '203.0.113.7', userAgent: 'ua2', detail: 'unlocked by admin admin-id' });
  });
});
