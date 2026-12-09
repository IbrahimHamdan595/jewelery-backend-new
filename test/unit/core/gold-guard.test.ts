import { describe, expect, it } from 'vitest';
import { ACK_TOLERANCE_MICROS, parseAckInstant, ageMinutes, assertRateAcceptable, requiresAck, staleRateAck, staleRateAckField } from '../../../src/core/gold-guard.js';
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

describe('assertRateAcceptable years 1-99', () => {
  it('an ack of 0099-06-01T00:00:00Z on a 1999 market-closed rate → 409 STALE_RATE_ACK_MISMATCH; 1999 passes', () => {
    const r = rate({ fetchedAt: '1999-06-01 00:00:00+00' });
    expect(codeOf(r, ack('0099-06-01T00:00:00Z'))).toBe('STALE_RATE_ACK_MISMATCH');
    expect(() => assertRateAcceptable(r, ack('1999-06-01T00:00:00Z'), NOW)).not.toThrow();
  });
});

describe('parseAckInstant', () => {
  const DAY = { type: 'datetime_from_date_parsing', msg: 'Input should be a valid datetime or date, day value is outside expected range', ctx: { error: 'day value is outside expected range' } };
  const MONTH = { type: 'datetime_from_date_parsing', msg: 'Input should be a valid datetime or date, month value is outside expected range of 1-12', ctx: { error: 'month value is outside expected range of 1-12' } };
  const EXTRA = { type: 'datetime_from_date_parsing', msg: 'Input should be a valid datetime or date, unexpected extra characters at the end of the input', ctx: { error: 'unexpected extra characters at the end of the input' } };
  const YEAR0 = { type: 'datetime_parsing', msg: 'Input should be a valid datetime, year 0 is out of range', ctx: { error: 'year 0 is out of range' } };
  const PARSE = { type: 'datetime_parsing', msg: 'Input should be a valid datetime' };

  it.each([
    ['2025-02-30T10:00:00Z', DAY],
    ['2025-02-29', DAY],
    ['2025-13-01T10:00:00Z', MONTH],
    ['0000-13-01T10:00:00Z', MONTH],
    ['2025-00-10T10:00:00Z', MONTH],
    ['0000-02-30T10:00:00Z', DAY],
    ['0000-06-01T00:00:00Z', YEAR0],
    ['2025-06-01T25:00:00Z', EXTRA],
    ['2025-06-01T25:00Z', EXTRA], // no seconds
    ['2025-06-01T10:61Z', EXTRA],
    ['2025-06-01T25:00:00', EXTRA], // no zone: the time is judged before the zone rule
    ['2025-06-01T10:00:00.123+24:00', EXTRA], // a fraction, then a zone
    ['2025-06-01T10:00:00+24', EXTRA], // an hours-only offset
    ['2025-06-01T10:00:00+2360', EXTRA], // an offset without its colon
    ['x2025-02-30T10:00:00Z', PARSE], // anchored at the start
    ['2025-06-01T10:61:00Z', EXTRA],
    ['2025-06-01T10:00:60Z', EXTRA],
    ['2025-06-01T10:00:00+24:00', EXTRA],
    ['2025-06-01T10:00:00+23:60', EXTRA],
    ['0000-06-01T25:00:00Z', EXTRA], // the time is judged before year 0
    ['2025-02-28', PARSE], // Phase 4: a zone is required
    ['2025-06-01T10:00:00', PARSE],
    ['nope', PARSE],
    // Node only (registered in phase-08's contract): trailing text gets the plain wording, Pydantic's extra-characters text
    ['2025-06-01T10:00:00Zjunk', PARSE],
    // Node only (registered in phase-08's contract): refused, where Pydantic accepts them
    ['2025-06-01T10:00Z', PARSE], // no seconds
    ['2025-06-01t10:00:00z', PARSE], // lowercase t and z
    ['2025-06-01_10:00:00Z', PARSE], // a '_' separator
    ['2025-06-01T10:00:00.1234567Z', PARSE], // 7 fraction digits
    ['1748772000', PARSE], // epoch seconds
  ])('%s', (raw, want) => {
    expect(parseAckInstant(raw)).toEqual(want);
  });

  it.each(['2024-02-29T10:00:00Z', '0099-06-01T00:00:00+00:00', '2026-12-01T09:00:00+23:59', '2025-01-15T10:00:00Z', '2025-12-31T10:00:00Z'])('%s passes', (raw) => {
    expect(parseAckInstant(raw)).toBeNull();
  });

  it("an hours-only offset passes, after a T or a space ('+05'); Pydantic refuses it (extra characters)", () => {
    expect(parseAckInstant('2025-06-01T10:00:00+05')).toBeNull();
    expect(parseAckInstant('2025-06-01 10:00:00+05')).toBeNull();
  });
});

describe('ack schema', () => {
  it('the ack schema refuses a zone-less timestamp', () => {
    const r = staleRateAck.safeParse({ rate_fetched_at: '2026-12-01T09:00:00' });
    expect(r.success).toBe(false);
    const issue = r.error?.issues[0] as { message: string; params?: { pydantic: { type: string } } };
    expect(issue.message).toBe('Input should be a valid datetime');
    expect(issue.params?.pydantic.type).toBe('datetime_parsing');
    const day = staleRateAck.safeParse({ rate_fetched_at: '2025-02-30T10:00:00Z' });
    const dayIssue = day.error?.issues[0] as { message: string; params?: { pydantic: unknown } };
    expect(dayIssue.message).toBe('Input should be a valid datetime or date, day value is outside expected range');
    expect(dayIssue.params?.pydantic).toEqual({ type: 'datetime_from_date_parsing', ctx: { error: 'day value is outside expected range' } });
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
