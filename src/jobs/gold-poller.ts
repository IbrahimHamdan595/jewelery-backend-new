import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.js';
import type { GoldFeed } from '../core/gold-feed.js';
import { insertRate } from '../core/gold-rate.js';
import type { Notify } from '../core/notify.js';
import type { Db, DbOrTx } from '../db/client.js';
import { goldPollerState } from '../db/schema.js';

/** The claim runs this much early, so timer jitter never skips a whole interval. */
const CLAIM_SLACK_SECONDS = 30;

export type PollerState = { failures: number; alerted: boolean };
export type PollOutcome = { ok: true; rate24k: string; source: string } | { ok: false; error: string };
export type PollAlert = { message: string; mention: boolean };

/** Python's rules and texts: one alert at the threshold, one when the feed comes back after an alert. */
export function nextPollerState(prev: PollerState, outcome: PollOutcome, threshold: number): { state: PollerState; alert: PollAlert | null } {
  if (outcome.ok) {
    const alert = prev.alerted
      ? { message: `:white_check_mark: Gold rate feed recovered after ${prev.failures} failed attempts. Latest: ${outcome.rate24k} (${outcome.source}).`, mention: false }
      : null;
    return { state: { failures: 0, alerted: false }, alert };
  }
  const failures = prev.failures + 1;
  if (prev.alerted || failures < threshold) return { state: { failures, alerted: prev.alerted }, alert: null };
  return {
    state: { failures, alerted: true },
    alert: {
      message: `:warning: Gold rate feed is stale — ${failures} consecutive failures. Last error: \`${outcome.error}\`. Customers are being served the last cached rate.`,
      mention: true,
    },
  };
}

/** One statement on the database clock: the prior state, or null when another instance polled within the interval. */
async function claimPoll(db: Db, refreshMinutes: number): Promise<PollerState | null> {
  const { rows } = await db.execute<{ consecutive_failures: number; alerted: boolean }>(sql`
    INSERT INTO gold_poller_state AS s (id, last_attempt_at) VALUES (1, now())
    ON CONFLICT (id) DO UPDATE SET last_attempt_at = now()
      WHERE s.last_attempt_at IS NULL OR s.last_attempt_at <= now() - make_interval(secs => ${refreshMinutes * 60 - CLAIM_SLACK_SECONDS})
    RETURNING s.consecutive_failures, s.alerted`);
  const row = rows[0];
  // a first insert returns the column defaults (0, false), which is the right prior state
  return row ? { failures: row.consecutive_failures, alerted: row.alerted } : null;
}

export type GoldPoller = { tick(): Promise<'polled' | 'skipped'>; start(): void; stop(): Promise<void> };
type Deps = { db: Db; feed: GoldFeed; notify: Notify; gold: Config['gold']; log: FastifyBaseLogger; onNewRate(): void };

const errorText = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : 'unexpected error');
const RESET: PollerState = { failures: 0, alerted: false };

const saveState = (db: DbOrTx, s: PollerState) =>
  db.update(goldPollerState).set({ consecutiveFailures: s.failures, alerted: s.alerted }).where(sql`${goldPollerState.id} = 1`);

export function goldPoller(d: Deps): GoldPoller {
  const { db, log } = d;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> | null = null;

  /** Feed first with no connection held, then the row and the reset state in one transaction. */
  async function fetchAndStore(): Promise<PollOutcome> {
    try {
      const quote = await d.feed.fetchGoldRate();
      const row = await db.transaction(async (tx) => {
        const r = await insertRate(tx, quote.value, quote.source);
        await saveState(tx, RESET);
        return r;
      });
      return { ok: true, rate24k: row.rate24k, source: quote.source };
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
  }

  async function tick(): Promise<'polled' | 'skipped'> {
    const prev = await claimPoll(db, d.gold.refreshMinutes);
    if (!prev) return 'skipped';
    const outcome = await fetchAndStore();
    const { state, alert } = nextPollerState(prev, outcome, d.gold.alertFailureThreshold);
    if (outcome.ok) {
      d.onNewRate();
      log.info({ rate24k: outcome.rate24k, source: outcome.source }, 'gold rate polled');
    } else {
      await saveState(db, state);
      log.warn({ failures: state.failures, error: outcome.error }, 'gold rate poll failed');
    }
    if (alert) d.notify.alert(alert.message, { mention: alert.mention });
    return 'polled';
  }

  // a timer callback is skipped while a tick still runs
  function run(): void {
    if (running) return;
    running = tick()
      .catch((e: unknown) => log.error({ err: e }, 'gold poll tick failed'))
      .finally(() => {
        running = null;
      });
  }

  return {
    tick,
    start() {
      run();
      timer = setInterval(run, d.gold.refreshMinutes * 60_000);
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
  };
}
