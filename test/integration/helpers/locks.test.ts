import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { users } from '../../../src/db/schema.js';
import type { Db } from '../../../src/db/client.js';
import { holdRowLock, waitForLockWaiters } from '../../helpers/app.js';
import { createTestDatabase } from '../../helpers/db.js';
import { seedDatabase } from '../../../src/db/seed.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let userId: string;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'lock@example.com', password: 'correct-horse-1' });
  userId = (await db.select({ id: users.id }).from(users))[0]!.id;
});
afterAll(() => t.close());

const rename = (name: string) => db.update(users).set({ name }).where(eq(users.id, userId));
const nameNow = async () => (await db.select({ name: users.name }).from(users).where(eq(users.id, userId)))[0]!.name;

it('a held lock blocks a writer until release; the waiter is seen', async () => {
  const hold = await holdRowLock(t.url, 'users', userId);
  let write: Promise<unknown> | undefined;
  try {
    let settled = false;
    write = rename('blocked').then(() => (settled = true));
    await waitForLockWaiters(t.url, 1, 'users');
    expect(settled).toBe(false);
  } finally {
    await hold.release();
  }
  await write;
  expect(await nameNow()).toBe('blocked');
  await hold.release(); // a second release is harmless
});

it('before runs on the holder connection ahead of COMMIT', async () => {
  const hold = await holdRowLock(t.url, 'users', userId, async (c) => {
    await c.query('UPDATE users SET name = $1 WHERE id = $2', ['from-holder', userId]);
  });
  await hold.release();
  expect(await nameNow()).toBe('from-holder');
});

it('waitForLockWaiters throws when nobody waits', async () => {
  await expect(waitForLockWaiters(t.url, 1, 'users', 150)).rejects.toThrow(/expected 1 sessions waiting on users, saw 0/);
});

it('a waiter on another table does not count', async () => {
  const hold = await holdRowLock(t.url, 'users', userId);
  const write = rename('other-table').then(() => undefined); // a drizzle builder runs only once then'd
  try {
    await waitForLockWaiters(t.url, 1, 'users'); // the waiter is real
    await expect(waitForLockWaiters(t.url, 1, 'gold_lots', 150)).rejects.toThrow(/waiting on gold_lots, saw 0/);
  } finally {
    await hold.release();
  }
  await write;
});

it('release in finally frees the row even when the test body throws', async () => {
  const hold = await holdRowLock(t.url, 'users', userId);
  await expect(
    (async () => {
      try {
        throw new Error('test body failed');
      } finally {
        await hold.release();
      }
    })(),
  ).rejects.toThrow('test body failed');
  await expect(db.execute(sql`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE NOWAIT`)).resolves.toBeDefined();
});
