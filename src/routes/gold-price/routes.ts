import { eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { parseCalendarFilter } from '../../core/daterange.js';
import { FeedsDownError, MAX_PLAUSIBLE_DRIFT, type GoldFeed } from '../../core/gold-feed.js';
import {
  currentRate, goldRateOut, historyBetween, historyDailyCloses, historyPoint, historySince, insertRate, lastLiveRate, type RateCache,
} from '../../core/gold-rate.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { Dec } from '../../core/money.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import type { Db, Tx } from '../../db/client.js';
import { goldRateOverrides } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { RANGE_HOURS, historyQuery, overrideBody } from './schemas.js';

export const FEEDS_DOWN_DETAIL = 'Both gold rate feeds are down (GoldAPI and goldprice.org). Try again in a few minutes.';
// pg_advisory_xact_lock key for override set/clear; the other is BANK_ACCOUNT_CODE_LOCK_KEY (core/bank.ts)
export const GOLD_OVERRIDE_LOCK_KEY = 4_604_001;

/** Lock order: this business-level lock first, then the ledger head (inside appendInventoryEvent). Returns the override it deactivated. */
async function deactivateActive(tx: Tx): Promise<{ id: string; rate24K: string } | undefined> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${GOLD_OVERRIDE_LOCK_KEY})`);
  const [prior] = await tx
    .update(goldRateOverrides)
    .set({ isActive: false, clearedAt: sql`now()` })
    .where(eq(goldRateOverrides.isActive, true))
    .returning({ id: goldRateOverrides.id, rate24K: goldRateOverrides.rate24K });
  return prior;
}

const setOverride = (db: Db, rate: string, reason: string, actorId: string) =>
  db.transaction(async (tx) => {
    const prior = await deactivateActive(tx);
    const id = newId();
    await tx.insert(goldRateOverrides).values({ id, rate24K: rate, setBy: actorId, isActive: true });
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET,
      actorUserId: actorId,
      refType: 'gold_rate_override',
      refId: id,
      payload: { rate_24k: rate, prior_rate_24k: prior?.rate24K ?? null, reason },
    });
  });

const clearOverride = (db: Db, actorId: string) =>
  db.transaction(async (tx) => {
    const prior = await deactivateActive(tx);
    // nothing active: nothing changed, so nothing is audited (owner decision 1)
    if (!prior) return;
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT.GOLD_RATE_OVERRIDE_CLEARED,
      actorUserId: actorId,
      refType: 'gold_rate_override',
      refId: prior.id,
      payload: { prior_rate_24k: prior.rate24K },
    });
  });

async function refresh(db: Db, feed: GoldFeed, actorId: string, log: Pick<FastifyBaseLogger, 'warn'>) {
  // the feed (worst case 2 x (4 + 4) s + 2 x 0.75 s backoff = 17.5 s, plus the reference query) is called before any connection or lock is taken
  const quote = await feed.fetchGoldRate().catch((e: unknown) => {
    if (!(e instanceof FeedsDownError)) throw e;
    log.warn({ cause: e.message }, 'gold refresh: both feeds failed');
    throw new HttpError(502, FEEDS_DOWN_DETAIL);
  });
  const row = await db.transaction(async (tx) => {
    const r = await insertRate(tx, quote.value, quote.source);
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT.GOLD_RATE_REFRESH_TRIGGERED,
      actorUserId: actorId,
      refType: 'gold_rate_history',
      refId: r.id,
      payload: { rate_24k: r.rate24k, source: quote.source },
    });
    return r;
  });
  return { rate: row.rate24k, source: quote.source };
}

export const goldPriceRoutes: FastifyPluginAsyncZod<{
  db: Db;
  auth: AuthHooks;
  gold: Config['gold'];
  feed: GoldFeed;
  rates: RateCache;
}> = async (app, { db, auth, gold, feed, rates }) => {
  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireUser }, async () =>
    goldRateOut(currentRate(await rates.get(), gold)),
  );

  app.get('/history', { preValidation: auth.requireUser, schema: { querystring: historyQuery } }, async (req) => {
    const { range, granularity, date } = req.query;
    const cal = parseCalendarFilter(granularity ?? '', date ?? '');
    const rows = cal
      ? await (granularity === 'year' ? historyDailyCloses : historyBetween)(db, cal)
      : await historySince(db, RANGE_HOURS.get(range ?? '24h') ?? 24);
    return rows.map(historyPoint);
  });

  app.post('/refresh', { preValidation: auth.requireAdmin }, async (req) => {
    const out = await refresh(db, feed, signedIn(req).id, req.log);
    rates.invalidate();
    return out;
  });

  app.post('/override', { preValidation: auth.requireAdmin, schema: { body: overrideBody } }, async (req) => {
    const { rate_24k, reason, confirm } = req.body;
    // the feed's own ±20% rule: a typo (9.50 for 95.00) would price every sale at a tenth, with no stale prompt
    const ref = confirm ? null : await lastLiveRate(db, { anyAge: true });
    if (ref?.gt(0) && new Dec(rate_24k).minus(ref).abs().div(ref).gt(MAX_PLAUSIBLE_DRIFT)) {
      throw new HttpError(422, `Rate ${rate_24k} is more than 20% away from the last live rate ${ref.toFixed(2)}. Check it, then confirm.`);
    }
    await setOverride(db, rate_24k, reason, signedIn(req).id);
    rates.invalidate();
    return { message: 'Override set', rate_24k };
  });

  app.delete('/override', { preValidation: auth.requireAdmin }, async (req) => {
    await clearOverride(db, signedIn(req).id);
    rates.invalidate();
    return { message: 'Override cleared' };
  });
};
