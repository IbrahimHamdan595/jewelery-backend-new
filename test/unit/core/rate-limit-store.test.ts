import { afterEach, describe, expect, it, vi } from 'vitest';
import { pgRateLimitStore } from '../../../src/core/rate-limit-store.js';
import type { Db } from '../../../src/db/client.js';

type Fake = { db: Db; execute: ReturnType<typeof vi.fn> };
const fake = (impl: () => Promise<unknown>): Fake => {
  const execute = vi.fn(impl);
  return { db: { execute } as unknown as Db, execute };
};
const oneRow = () => Promise.resolve({ rows: [{ count: 1, ttl_ms: 1000 }] });
const incr = (db: Db) =>
  new Promise<unknown>((resolve, reject) => new (pgRateLimitStore(db))({}).incr('k', (e, r) => (e ? reject(e) : resolve(r)), 60_000, 5));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('pgRateLimitStore with a stubbed database', () => {
  it('a statement that returns no row is an error, not a count', async () => {
    const f = fake(() => Promise.resolve({ rows: [] }));
    await expect(incr(f.db)).rejects.toThrow('rate_limit_hits returned no row');
  });

  it('the cleanup runs at most once a minute: not at 59.999 s, again at exactly 60 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    const f = fake(oneRow);
    const store = new (pgRateLimitStore(f.db))({});
    const hit = () => new Promise((resolve) => store.incr('k', () => resolve(null), 60_000, 5));
    const deletes = () => f.execute.mock.calls.length;
    await hit(); // 1 hit + 1 cleanup
    expect(deletes()).toBe(2);
    vi.setSystemTime(new Date('2026-12-01T10:00:59.999Z'));
    await hit(); // 1 hit, no cleanup
    expect(deletes()).toBe(3);
    vi.setSystemTime(new Date('2026-12-01T10:01:00.000Z'));
    await hit(); // 1 hit + 1 cleanup
    expect(deletes()).toBe(5);
  });

  it('a failing cleanup is logged and never reaches the request', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let n = 0;
    const f = fake(() => (n++ === 0 ? oneRow() : Promise.reject(new Error('delete refused'))));
    await expect(incr(f.db)).resolves.toEqual({ current: 1, ttl: 1000 });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('rate_limit_hits cleanup failed:', 'delete refused'));
  });

  it('a cleanup that fails with something that is no Error is logged as it is', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let n = 0;
    const f = fake(() => (n++ === 0 ? oneRow() : Promise.reject('plain text')));
    await incr(f.db);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('rate_limit_hits cleanup failed:', 'plain text'));
  });
});
