import { describe, expect, it } from 'vitest';
import { ACK_TOLERANCE_MICROS, ageMinutes, assertRateAcceptable, requiresAck, staleRateAck, staleRateAckField } from '../../../src/core/gold-guard.js';
import { HttpError } from '../../../src/core/http-errors.js';
import type { CurrentRate } from '../../../src/core/gold-rate.js';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const FETCHED = '2026-12-01 09:00:00+00';

const rate = (o: Partial<CurrentRate> = {}): CurrentRate => ({
  source: 'live',
  rate24k: '85.18',
  rate22k: '78.11',
  rate21k: '74.53',
  rate18k: '63.88',
  fetchedAt: FETCHED,
  isStale: true,
  marketClosed: true,
  ...o,
});
const ack = (rate_fetched_at: string) => ({ rate_fetched_at });
const detailOf = (fn: () => void): unknown => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HttpError);
    expect((e as HttpError).status).toBe(409);
    return (e as HttpError).detail;
  }
  throw new Error('did not throw');
};
const codeOf = (r: CurrentRate, a: { rate_fetched_at: string }) => (detailOf(() => assertRateAcceptable(r, a, NOW)) as { code: string }).code;

describe('assertRateAcceptable', () => {
  it('fresh rate passes without ack', () => {
    expect(requiresAck(rate({ marketClosed: false, isStale: false }))).toBe(false);
    expect(() => assertRateAcceptable(rate({ marketClosed: false }), undefined, NOW)).not.toThrow();
  });

  it('override passes even if flagged closed', () => {
    expect(() => assertRateAcceptable(rate({ source: 'override' }), null, NOW)).not.toThrow();
  });

  it('market closed without ack → 409 with the exact detail', () => {
    expect(detailOf(() => assertRateAcceptable(rate(), undefined, NOW))).toEqual({
      code: 'STALE_RATE_ACK_REQUIRED',
      message: 'Gold rate has not refreshed since 2026-12-01T09:00:00+00:00 (60 minutes ago).',
      rate_24k: '85.18',
      rate_fetched_at: '2026-12-01T09:00:00+00:00',
      age_minutes: 60,
    });
    expect(codeOf(rate(), null as never)).toBe('STALE_RATE_ACK_REQUIRED');
  });

  it('matching ack passes', () => {
    expect(() => assertRateAcceptable(rate(), ack('2026-12-01T09:00:00Z'), NOW)).not.toThrow();
  });

  it('ack in another offset compares equal', () => {
    expect(() => assertRateAcceptable(rate(), ack('2026-12-01T11:00:00+02:00'), NOW)).not.toThrow();
  });

  it('ack truncated to milliseconds still matches', () => {
    const r = rate({ fetchedAt: '2026-12-01 09:00:00.123456+00' });
    expect(() => assertRateAcceptable(r, ack('2026-12-01T09:00:00.123Z'), NOW)).not.toThrow();
  });

  it('0.999999 s apart passes; exactly 1 s apart → 409 MISMATCH', () => {
    expect(ACK_TOLERANCE_MICROS).toBe(1_000_000);
    expect(() => assertRateAcceptable(rate(), ack('2026-12-01T09:00:00.999999Z'), NOW)).not.toThrow();
    expect(() => assertRateAcceptable(rate(), ack('2026-12-01T08:59:59.000001Z'), NOW)).not.toThrow();
    expect(detailOf(() => assertRateAcceptable(rate(), ack('2026-12-01T09:00:01Z'), NOW))).toEqual({
      code: 'STALE_RATE_ACK_MISMATCH',
      message: 'The gold rate changed since you confirmed it. Please review and confirm again.',
      rate_24k: '85.18',
      rate_fetched_at: '2026-12-01T09:00:00+00:00',
      age_minutes: 60,
    });
    expect(codeOf(rate(), ack('2026-12-01T08:59:59Z'))).toBe('STALE_RATE_ACK_MISMATCH');
  });

  it('ack for a different rate is rejected', () => {
    expect(codeOf(rate(), ack('2026-12-01T09:10:00Z'))).toBe('STALE_RATE_ACK_MISMATCH');
  });
});

describe('ageMinutes', () => {
  it('age floors and clamps', () => {
    expect(ageMinutes('2026-12-01 09:00:06+00', NOW)).toBe(59); // 59.9 minutes
    expect(ageMinutes('2026-12-01 09:00:00+00', NOW)).toBe(60);
    expect(ageMinutes('2026-12-01 10:05:00+00', NOW)).toBe(0); // a fetch in the future
  });
});

describe('ack schema', () => {
  it('the ack schema refuses a zone-less timestamp', () => {
    const r = staleRateAck.safeParse({ rate_fetched_at: '2026-12-01T09:00:00' });
    expect(r.success).toBe(false);
    const issue = r.error?.issues[0] as { message: string; params?: { pydantic: { type: string } } };
    expect(issue.message).toBe('Input should be a valid datetime');
    expect(issue.params?.pydantic.type).toBe('datetime_parsing');
    expect(staleRateAck.safeParse({ rate_fetched_at: 'nope' }).success).toBe(false);
    expect(staleRateAck.safeParse({ rate_fetched_at: 5 }).success).toBe(false);
  });

  it('staleRateAckField accepts undefined, null and a zoned value', () => {
    expect(staleRateAckField.safeParse(undefined).success).toBe(true);
    expect(staleRateAckField.safeParse(null).success).toBe(true);
    expect(staleRateAckField.safeParse({ rate_fetched_at: '2026-12-01T09:00:00Z' }).success).toBe(true);
    expect(staleRateAckField.safeParse({ rate_fetched_at: '2026-12-01T09:00:00' }).success).toBe(false);
  });
});
