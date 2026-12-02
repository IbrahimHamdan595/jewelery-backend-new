import type { FastifyRateLimitStore, FastifyRateLimitStoreCtor } from '@fastify/rate-limit';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';

const MINUTE_MS = 60_000;
/** The store counts database-clock minutes only: any other window would be silently weaker or stricter, so refuse it. */
function assertMinuteWindow(timeWindow: unknown): void {
  if (timeWindow !== MINUTE_MS) throw new Error(`pgRateLimitStore only implements 1-minute windows (timeWindow: 60000), got ${String(timeWindow)}`);
}
type Result = { current: number; ttl: number };
type Callback = (error: Error | null, result?: Result) => void;

/**
 * A @fastify/rate-limit store (v11 contract: `new Store(options)` with `incr(key, cb, timeWindow, max)` and
 * `child(routeOptions)`) on the UNLOGGED rate_limit_hits table, so every app instance shares one count. The window is
 * the database's clock minute, whatever timeWindow the route asks for (every limit here is "N per 1 minute").
 */
export function pgRateLimitStore(db: Db): FastifyRateLimitStoreCtor {
  let lastCleanup = 0;

  async function hit(key: string): Promise<Result> {
    const { rows } = await db.execute<{ count: number; ttl_ms: number }>(sql`
      INSERT INTO rate_limit_hits (key, window_start, count)
      VALUES (${key}, date_trunc('minute', now()), 1)
      ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limit_hits.count + 1
      RETURNING count, (extract(epoch FROM (date_trunc('minute', now()) + interval '1 minute' - clock_timestamp())) * 1000)::int AS ttl_ms`);
    const row = rows[0];
    if (!row) throw new Error('rate_limit_hits returned no row');
    cleanup();
    return { current: row.count, ttl: Math.max(row.ttl_ms, 0) };
  }

  /** Best effort, at most once a minute per process; never reaches the request. */
  function cleanup(): void {
    const now = Date.now();
    if (now - lastCleanup < MINUTE_MS) return;
    lastCleanup = now;
    db.execute(sql`DELETE FROM rate_limit_hits WHERE window_start < now() - interval '2 minutes'`).catch((e: unknown) => {
      console.error('rate_limit_hits cleanup failed:', e instanceof Error ? e.message : e);
    });
  }

  class PgRateLimitStore implements FastifyRateLimitStore {
    // a route-level limiter gets its own prefix so two routes never share a bucket
    constructor(
      options?: { timeWindow?: unknown },
      private readonly prefix = '',
    ) {
      // the plugin passes its global options; a bare `new Store({})` has none to check
      if (options?.timeWindow !== undefined) assertMinuteWindow(options.timeWindow);
    }
    incr(key: string, cb: Callback): void {
      hit(this.prefix + key).then(
        (r) => cb(null, r),
        (e: unknown) => cb(e instanceof Error ? e : new Error(String(e))),
      );
    }
    child(routeOptions: Parameters<FastifyRateLimitStore['child']>[0]): FastifyRateLimitStore {
      assertMinuteWindow((routeOptions as unknown as { timeWindow?: unknown }).timeWindow);
      const { method, url } = (routeOptions as unknown as { routeInfo?: { method?: unknown; url?: string } }).routeInfo ?? {};
      return new PgRateLimitStore(undefined, `${String(method)} ${url}|`);
    }
  }
  // the plugin constructs it with its options, which this store does not use
  return PgRateLimitStore as unknown as FastifyRateLimitStoreCtor;
}
