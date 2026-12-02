import type { FastifyRateLimitStore } from '@fastify/rate-limit';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgRateLimitStore } from '../../../src/core/rate-limit-store.js';
import type { Db } from '../../../src/db/client.js';
import { freshMinute } from '../../helpers/app.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
});
afterAll(() => t.close());

type Store = FastifyRateLimitStore;
const incr = (s: Store, key: string) =>
  new Promise<{ current: number; ttl: number }>((resolve, reject) => s.incr(key, (e, r) => (e ? reject(e) : resolve(r!)), 60_000, 5));
const hits = async (key: string) =>
  (await db.execute<{ count: number }>(sql`SELECT count FROM rate_limit_hits WHERE key = ${key} ORDER BY window_start`)).rows.map((r) => r.count);

describe('pgRateLimitStore', () => {
  it('counts hits per key within a window', async () => {
    await freshMinute(db); // the store counts database-clock minutes: this run must not straddle one
    const s = new (pgRateLimitStore(db))({});
    expect((await incr(s, 'k1')).current).toBe(1);
    expect((await incr(s, 'k1')).current).toBe(2);
    expect((await incr(s, 'k2')).current).toBe(1);
    const { ttl } = await incr(s, 'k1');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });

  it('a new window starts at 1', async () => {
    const s = new (pgRateLimitStore(db))({});
    await incr(s, 'k3');
    await db.execute(sql`UPDATE rate_limit_hits SET window_start = window_start - interval '1 minute' WHERE key = 'k3'`);
    expect((await incr(s, 'k3')).current).toBe(1);
    expect(await hits('k3')).toEqual([1, 1]);
  });

  it('two stores on the same database share one count', async () => {
    await freshMinute(db);
    const a = new (pgRateLimitStore(db))({});
    const b = new (pgRateLimitStore(db))({});
    for (let i = 0; i < 3; i++) {
      await incr(a, 'shared');
      await incr(b, 'shared');
    }
    expect((await incr(a, 'shared')).current).toBe(7);
    expect(await hits('shared')).toEqual([7]);
  });

  it('refuses a window that is not one minute, instead of silently counting minutes', () => {
    const Store = pgRateLimitStore(db);
    expect(() => new Store({ timeWindow: 1000 } as never)).toThrow('1-minute');
    expect(() => new Store({}).child({ timeWindow: 3_600_000, routeInfo: {} } as never)).toThrow('1-minute');
    expect(() => new Store({}).child({ routeInfo: {} } as never)).toThrow('1-minute');
  });

  it('a route-level child keeps its own count', async () => {
    const s = new (pgRateLimitStore(db))({});
    const c = s.child({ timeWindow: 60_000, routeInfo: { method: 'POST', url: '/x' } } as never);
    await incr(s, 'kc');
    expect((await incr(c, 'kc')).current).toBe(1);
  });

  it('expired windows are cleaned up', async () => {
    await db.execute(sql`INSERT INTO rate_limit_hits (key, window_start, count) VALUES ('old', now() - interval '10 minutes', 4)`);
    const s = new (pgRateLimitStore(db))({}); // a fresh store has never cleaned, so its first hit does
    await incr(s, 'fresh');
    await expect.poll(() => hits('old')).toEqual([]);
    expect(await hits('fresh')).toEqual([1]);
  });
});
