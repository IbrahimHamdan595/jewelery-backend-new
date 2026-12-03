import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { goldPoller, nextPollerState, type PollerState } from '../../../src/jobs/gold-poller.js';
import type { Db } from '../../../src/db/client.js';

const fail = (error = 'FeedsDownError: both down') => ({ ok: false, error }) as const;
const ok = { ok: true, rate24k: '85.18', source: 'goldapi' } as const;
const step = (s: PollerState) => nextPollerState(s, fail(), 3);

describe('nextPollerState (threshold 3)', () => {
  it('failures 0 → 1 → 2: no alert', () => {
    const a = step({ failures: 0, alerted: false });
    const b = step(a.state);
    expect([a.state, a.alert, b.state, b.alert]).toEqual([{ failures: 1, alerted: false }, null, { failures: 2, alerted: false }, null]);
  });

  it('the third failure alerts once, with a mention and the exact text', () => {
    const r = step({ failures: 2, alerted: false });
    expect(r.state).toEqual({ failures: 3, alerted: true });
    expect(r.alert).toEqual({
      message: ':warning: Gold rate feed is stale — 3 consecutive failures. Last error: `FeedsDownError: both down`. Customers are being served the last cached rate.',
      mention: true,
    });
  });

  it('a fourth failure does not alert again', () => {
    expect(step({ failures: 3, alerted: true })).toEqual({ state: { failures: 4, alerted: true }, alert: null });
  });

  it("success after an alert sends 'recovered after 4 failed attempts. Latest: 85.18 (goldapi).' and resets", () => {
    expect(nextPollerState({ failures: 4, alerted: true }, ok, 3)).toEqual({
      state: { failures: 0, alerted: false },
      alert: { message: ':white_check_mark: Gold rate feed recovered after 4 failed attempts. Latest: 85.18 (goldapi).', mention: false },
    });
  });

  it('success without an alert is silent and resets', () => {
    expect(nextPollerState({ failures: 2, alerted: false }, ok, 3)).toEqual({ state: { failures: 0, alerted: false }, alert: null });
  });
});

describe('the interval', () => {
  afterEach(() => vi.useRealTimers());

  it('skips a timer tick while one runs, runs again after, and stop clears the interval', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let release: (v: { rows: [] }) => void = () => {};
    const execute = vi
      .fn()
      .mockReturnValueOnce(new Promise((r) => (release = r)))
      .mockResolvedValue({ rows: [] }); // every claim is refused: the tick is skipped at once
    const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
    const poller = goldPoller({
      db: { execute } as unknown as Db,
      feed: { fetchGoldRate: vi.fn() },
      notify: { alert: vi.fn(), flush: vi.fn() },
      gold: { refreshMinutes: 2, alertFailureThreshold: 3, apiUrl: '', apiKey: '', goldpriceUrl: '', pollerEnabled: true },
      log,
      onNewRate: vi.fn(),
    });
    poller.start();
    expect(execute).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(execute).toHaveBeenCalledTimes(1); // the first claim is still pending
    release({ rows: [] });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(execute).toHaveBeenCalledTimes(2);
    await poller.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('logs an error, and keeps running, when a tick throws', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const log = { error: vi.fn() } as unknown as FastifyBaseLogger;
    const poller = goldPoller({
      db: { execute: vi.fn().mockRejectedValue(new Error('db down')) } as unknown as Db,
      feed: { fetchGoldRate: vi.fn() },
      notify: { alert: vi.fn(), flush: vi.fn() },
      gold: { refreshMinutes: 1, alertFailureThreshold: 3, apiUrl: '', apiKey: '', goldpriceUrl: '', pollerEnabled: true },
      log,
      onNewRate: vi.fn(),
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await poller.stop();
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledWith({ err: new Error('db down') }, 'gold poll tick failed');
  });
});
