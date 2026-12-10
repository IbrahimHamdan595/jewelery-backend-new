import { Dec, fixedHalfEven } from './money.js';

export const AGING_BUCKETS = ['0_30', '31_60', '61_90', '90_plus'] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

/** Python's _bucket: a negative age (a future due date) lands in 0_30. */
export const agingBucket = (days: number): AgingBucket => (days <= 30 ? '0_30' : days <= 60 ? '31_60' : days <= 90 ? '61_90' : '90_plus');

// Date.parse of the ISO text, not Date.UTC(y, m, d), which maps years 0-99 to 19xx
const DAY_MS = 86_400_000;
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export const emptyBuckets = (): Record<AgingBucket, Dec> => ({ '0_30': new Dec(0), '31_60': new Dec(0), '61_90': new Dec(0), '90_plus': new Dec(0) });

export const bucketsOut = (b: Record<AgingBucket, Dec>): Record<AgingBucket, string> =>
  Object.fromEntries(AGING_BUCKETS.map((k) => [k, fixedHalfEven(b[k], 2)])) as Record<AgingBucket, string>;

/** Adds debit - credit to a running Dec that starts at `opening`; every figure prints at 2 places. */
export function runningStatement<E extends { debit: string; credit: string }>(opening: string, events: readonly E[]): { events: (E & { balance: string })[]; closing: string } {
  let run = new Dec(opening);
  const out = events.map((e) => {
    run = run.plus(e.debit).minus(e.credit);
    return { ...e, debit: fixedHalfEven(e.debit, 2), credit: fixedHalfEven(e.credit, 2), balance: fixedHalfEven(run, 2) };
  });
  return { events: out, closing: fixedHalfEven(run, 2) };
}
