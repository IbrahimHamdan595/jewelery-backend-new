import { z } from 'zod';
import type { Tx } from '../db/client.js';
import { epochMicros, isoformat } from './datetime-out.js';
import { ageMicros, type CurrentRate } from './gold-rate.js';
import { isCalendarDate } from './daterange.js';
import { HttpError, pydanticParams, type Wording } from './http-errors.js';
import { appendInventoryEvent, INVENTORY_EVENT } from './inventory-ledger.js';
import { money } from './money.js';

// Postgres keeps microseconds and a JavaScript date only milliseconds, so the ack cannot match exactly.
// Rates are at least 10 minutes apart, so a 1 s window still pins exactly one rate.
export const ACK_TOLERANCE_MICROS = 1_000_000;

const ACK_PARTS = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-](\d{2})(?::?(\d{2}))?)?)?/i;
const asDate = (text: string): Wording => ({ type: 'datetime_from_date_parsing', msg: `Input should be a valid datetime or date, ${text}`, ctx: { error: text } });
const EXTRA = 'unexpected extra characters at the end of the input';

const outOfRange = (n: string | undefined, max: number): boolean => Number(n ?? 0) > max;

function calendarWording(m: RegExpExecArray): Wording | null {
  const [, y, mo, d] = m;
  if (Number(mo) < 1 || Number(mo) > 12) return asDate('month value is outside expected range of 1-12');
  // year 0 is judged on year 2000's calendar (both leap), as dateField does
  if (!isCalendarDate(`${y === '0000' ? '2000' : y}-${mo}-${d}`)) return asDate('day value is outside expected range');
  return null;
}

/** null when acceptable; else Pydantic's wording, judged in its order: month, day, time (and offset), year 0, then Phase 4's zone rule. */
export function parseAckInstant(raw: string): Wording | null {
  const m = ACK_PARTS.exec(raw);
  if (m) {
    const [, y, , , h, mi, s, oh, om] = m;
    const bad = calendarWording(m);
    if (bad) return bad;
    if (outOfRange(h, 23) || outOfRange(mi, 59) || outOfRange(s, 59) || outOfRange(oh, 23) || outOfRange(om, 59)) {
      return asDate(EXTRA);
    }
    if (y === '0000') return { type: 'datetime_parsing', msg: 'Input should be a valid datetime, year 0 is out of range', ctx: { error: 'year 0 is out of range' } };
  }
  try {
    epochMicros(raw);
    return null;
  } catch {
    return { type: 'datetime_parsing', msg: 'Input should be a valid datetime' };
  }
}

const zoned = z.string().superRefine((s, ctx) => {
  const w = parseAckInstant(s);
  if (w) ctx.addIssue({ code: 'custom', message: w.msg, params: pydanticParams(w.type, w.ctx) });
});

export const staleRateAck = z.object({ rate_fetched_at: zoned });
export const staleRateAckField = staleRateAck.nullable().optional();
export type StaleRateAck = z.infer<typeof staleRateAck>;
type MaybeAck = StaleRateAck | null | undefined;

/** A live rate the market has stopped updating needs the cashier's confirmation; an override never does. */
export const requiresAck = (rate: CurrentRate): boolean => rate.source !== 'override' && rate.marketClosed;

export const ageMinutes = (fetchedAt: string, nowMs: number): number => Math.max(0, Math.floor(ageMicros(fetchedAt, nowMs) / 60e6));

export function assertRateAcceptable(rate: CurrentRate, ack: MaybeAck, nowMs = Date.now()): void {
  if (!requiresAck(rate)) return;
  const rateFetchedAt = isoformat(rate.fetchedAt);
  const age = ageMinutes(rate.fetchedAt, nowMs);
  const detail = (code: string, message: string) => ({ code, message, rate_24k: money(rate.rate24k), rate_fetched_at: rateFetchedAt, age_minutes: age });
  if (!ack) throw new HttpError(409, detail('STALE_RATE_ACK_REQUIRED', `Gold rate has not refreshed since ${rateFetchedAt} (${age} minutes ago).`));
  if (Math.abs(epochMicros(ack.rate_fetched_at) - epochMicros(rate.fetchedAt)) >= ACK_TOLERANCE_MICROS) {
    throw new HttpError(409, detail('STALE_RATE_ACK_MISMATCH', 'The gold rate changed since you confirmed it. Please review and confirm again.'));
  }
}

/** Never commits. A no-op unless an ack was required and given, so a client that always attaches one adds no rows. */
export async function recordStaleRateAck(
  tx: Tx,
  a: { actorUserId: string; rate: CurrentRate; refType: string; refId: string; context: 'ORDER' | 'BUYBACK'; ack: MaybeAck; nowMs?: number },
): Promise<void> {
  if (!a.ack || !requiresAck(a.rate)) return;
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.SALE_ON_STALE_RATE_ACK,
    actorUserId: a.actorUserId,
    refType: a.refType,
    refId: a.refId,
    payload: {
      rate_24k: money(a.rate.rate24k),
      rate_fetched_at: isoformat(a.rate.fetchedAt),
      age_minutes: ageMinutes(a.rate.fetchedAt, a.nowMs ?? Date.now()),
      context: a.context,
    },
  });
}
