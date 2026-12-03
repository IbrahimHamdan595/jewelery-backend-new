import { z } from 'zod';
import type { Tx } from '../db/client.js';
import { epochMicros, isoformat } from './datetime-out.js';
import { ageMicros, type CurrentRate } from './gold-rate.js';
import { HttpError, pydanticParams } from './http-errors.js';
import { appendInventoryEvent, INVENTORY_EVENT } from './inventory-ledger.js';
import { money } from './money.js';

// Postgres keeps microseconds and a JavaScript date only milliseconds, so the ack cannot match exactly.
// Rates are at least 10 minutes apart, so a 1 s window still pins exactly one rate.
export const ACK_TOLERANCE_MICROS = 1_000_000;

const zoned = z.string().superRefine((s, ctx) => {
  try {
    epochMicros(s);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Input should be a valid datetime', params: pydanticParams('datetime_parsing') });
  }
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
