import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoldFeed } from '../../../src/core/gold-feed.js';
import type { Notify } from '../../../src/core/notify.js';
import type { Config } from '../../../src/config.js';
import type { Db } from '../../../src/db/client.js';
import { goldPollerState, goldRateHistory } from '../../../src/db/schema.js';
import { goldPoller, type GoldPoller } from '../../../src/jobs/gold-poller.js';
import { startFeedStub, type FeedStub } from '../../../tools/ref/feed-stub.js';
import { harness } from '../../helpers/app.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let stub: FeedStub;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  stub = await startFeedStub();
});
afterAll(async () => {
  await stub.close();
  await t.close();
});
beforeEach(async () => {
  stub.mode('up');
  await db.delete(goldRateHistory);
  await db.delete(goldPollerState);
});

const gold: Config['gold'] = { apiUrl: '', apiKey: '', goldpriceUrl: '', refreshMinutes: 1, alertFailureThreshold: 3, pollerEnabled: true };
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
const fastFeed = () => createGoldFeed({ apiUrl: stub.goldapiUrl, apiKey: 'k', goldpriceUrl: stub.goldpriceUrl }, { timeoutMs: 500, backoffMs: 10 });

type Alerts = { message: string; mention: boolean }[];
function make(opts: { onNewRate?: () => void; alerts?: Alerts } = {}): GoldPoller {
  const notify: Notify = {
    alert: (message, o) => void opts.alerts?.push({ message, mention: o?.mention ?? false }),
    flush: async () => {},
  };
  return goldPoller({ db, feed: fastFeed(), notify, gold, log, onNewRate: opts.onNewRate ?? (() => {}) });
}
const ageClaim = () => db.execute(sql`UPDATE gold_poller_state SET last_attempt_at = last_attempt_at - interval '1 hour'`);
const rows = () => db.select().from(goldRateHistory);
const state = async () => (await db.select().from(goldPollerState))[0];

describe('goldPoller.tick', () => {
  it('first tick polls: one row with stored karats (18K 63.88), state reset', async () => {
    expect(await make().tick()).toBe('polled');
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ rate24K: '85.18', rate22K: '78.11', rate21K: '74.53', rate18K: '63.88', source: 'goldapi' });
    expect(await state()).toMatchObject({ consecutiveFailures: 0, alerted: false });
    expect(log.info).toHaveBeenCalledWith({ rate24k: '85.18', source: 'goldapi' }, 'gold rate polled');
  });

  it('the claim opens 30 seconds before the interval is up, not before and not after', async () => {
    const p = make();
    await p.tick();
    const age = (secs: number) => db.execute(sql`UPDATE gold_poller_state SET last_attempt_at = now() - make_interval(secs => ${secs})`);
    await age(25);
    expect(await p.tick()).toBe('skipped');
    await age(35);
    expect(await p.tick()).toBe('polled');
  });

  it('a second tick within the interval is skipped and calls no feed', async () => {
    const p = make();
    await p.tick();
    stub.mode('up');
    expect(await p.tick()).toBe('skipped');
    expect(stub.hits).toEqual({ goldapi: 0, goldprice: 0 });
    expect(await rows()).toHaveLength(1);
  });

  it('two pollers ticking at once: one feed call, one row', async () => {
    const results = await Promise.all([make().tick(), make().tick()]);
    expect([...results].sort()).toEqual(['polled', 'skipped']);
    expect(stub.hits.goldapi).toBe(1);
    expect(await rows()).toHaveLength(1);
  });

  it('three failed polls send one stale alert with a mention; the fourth sends none; the next success sends the recovery', async () => {
    const alerts: Alerts = [];
    const p = make({ alerts });
    stub.mode('down');
    for (let i = 0; i < 4; i++) {
      await p.tick();
      await ageClaim();
    }
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ mention: true });
    expect(alerts[0]?.message).toMatch(
      /^:warning: Gold rate feed is stale — 3 consecutive failures\. Last error: `FeedsDownError: goldapi: HTTP 503; goldprice: HTTP 503`\. Customers are being served the last cached rate\.$/,
    );
    expect(await state()).toMatchObject({ consecutiveFailures: 4, alerted: true });
    stub.mode('up');
    stub.set('goldapi', { status: 200, body: { price_gram_24k: 84.325 } }); // raw 84.325, stored 84.33
    await p.tick();
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toEqual({ message: ':white_check_mark: Gold rate feed recovered after 4 failed attempts. Latest: 84.33 (goldapi).', mention: false });
    expect(await state()).toMatchObject({ consecutiveFailures: 0, alerted: false });
  });

  it('failures from two instances add up to one alert', async () => {
    const alerts: Alerts = [];
    const a = make({ alerts });
    const b = make({ alerts });
    stub.mode('down');
    for (const p of [a, b, a, b]) {
      await p.tick();
      await ageClaim();
    }
    expect(alerts).toHaveLength(1);
    expect(await state()).toMatchObject({ consecutiveFailures: 4, alerted: true });
  });

  it('a feed value of 0 counts as a failure and writes no row', async () => {
    stub.mode('down');
    stub.set('goldapi', { status: 200, body: { price_gram_24k: 0 } });
    expect(await make().tick()).toBe('polled');
    expect(await rows()).toHaveLength(0);
    expect(await state()).toMatchObject({ consecutiveFailures: 1 });
    expect(log.warn).toHaveBeenCalledWith({ failures: 1, error: expect.stringContaining('FeedsDownError') }, 'gold rate poll failed');
  });

  it('a feed that throws something that is not an Error counts as a failure: unexpected error', async () => {
    const feed = { fetchGoldRate: () => Promise.reject('boom') };
    const p = goldPoller({ db, feed, notify: { alert: () => {}, flush: async () => {} }, gold, log, onNewRate: () => {} });
    expect(await p.tick()).toBe('polled');
    expect(log.warn).toHaveBeenCalledWith({ failures: 1, error: 'unexpected error' }, 'gold rate poll failed');
  });

  it('onNewRate is called after a successful poll only', async () => {
    const onNewRate = vi.fn();
    const p = make({ onNewRate });
    stub.mode('down');
    await p.tick();
    expect(onNewRate).not.toHaveBeenCalled();
    await ageClaim();
    stub.mode('up');
    await p.tick();
    expect(onNewRate).toHaveBeenCalledTimes(1);
  });

  it('stop waits for the tick in flight', async () => {
    stub.set('goldapi', { status: 200, body: { price_gram_24k: 85.18 }, delayMs: 200 });
    const p = make();
    p.start();
    await p.stop();
    expect(await rows()).toHaveLength(1);
  });
});

describe('the app', () => {
  it('GOLD_POLLER_ENABLED=false never claims the lease', async () => {
    const h = await harness({ GOLD_POLLER_ENABLED: 'false', GOLD_API_URL: stub.goldapiUrl, GOLDPRICE_URL: stub.goldpriceUrl });
    let n: number;
    try {
      await h.app.ready();
      n = (await h.db.select().from(goldPollerState)).length;
    } finally {
      await h.close();
    }
    expect(n).toBe(0);
    expect(stub.hits.goldapi).toBe(0);
  });

  it('polls once on ready and closes cleanly', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const h = await harness({ GOLD_POLLER_ENABLED: 'true', GOLD_API_URL: stub.goldapiUrl, GOLDPRICE_URL: stub.goldpriceUrl });
    try {
      await h.app.ready();
      await vi.waitFor(async () => expect(await h.db.select().from(goldRateHistory)).toHaveLength(1), { timeout: 2000 });
    } finally {
      await h.close();
      process.off('unhandledRejection', unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('closing the app waits for the poll in flight, so its row is written before the pool ends', async () => {
    stub.set('goldapi', { status: 200, body: { price_gram_24k: 85.18 }, delayMs: 300 });
    const h = await harness({ GOLD_POLLER_ENABLED: 'true', GOLD_API_URL: stub.goldapiUrl, GOLDPRICE_URL: stub.goldpriceUrl });
    let n: number;
    try {
      await h.app.ready();
      await vi.waitFor(() => expect(stub.hits.goldapi).toBe(1), { timeout: 2000 });
      await h.app.close();
      n = (await h.db.select().from(goldRateHistory)).length;
    } finally {
      await h.close();
    }
    expect(n).toBe(1);
  });
});
