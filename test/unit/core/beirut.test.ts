import { describe, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';

describe('beirutDate', () => {
  it.each([
    ['month rollover, last second', '2026-11-30T21:59:59Z', '2026-11-30'],
    ['month rollover, first second', '2026-11-30T22:00:00Z', '2026-12-01'],
    ['year rollover', '2026-12-31T22:00:00Z', '2027-01-01'],
    ['spring forward, before', '2026-03-28T21:59:59Z', '2026-03-28'],
    ['spring forward, after', '2026-03-28T22:00:00Z', '2026-03-29'],
    ['summer, before', '2026-07-31T20:59:59Z', '2026-07-31'],
    ['summer, after', '2026-07-31T21:00:00Z', '2026-08-01'],
    ['fall back, before', '2026-10-24T20:59:59Z', '2026-10-24'],
    ['fall back, the repeated 23:xx hour', '2026-10-24T21:30:00Z', '2026-10-24'],
    ['fall back, after', '2026-10-24T22:00:00Z', '2026-10-25'],
    ['Postgres text', '2026-11-30 22:30:00.123+00', '2026-12-01'],
    ['Postgres text with a +02 offset', '2026-12-01 00:30:00+02', '2026-12-01'],
    ['winter (UTC+2), last second', '2026-01-15T21:59:59Z', '2026-01-15'],
    ['winter (UTC+2), first second', '2026-01-15T22:00:00Z', '2026-01-16'],
    ['summer (UTC+3), last second', '2026-07-15T20:59:59Z', '2026-07-15'],
    ['summer (UTC+3), first second', '2026-07-15T21:00:00Z', '2026-07-16'],
    ['six fraction digits', '2026-11-30T21:59:59.999999Z', '2026-11-30'],
  ])('%s: %s', (_name, at, want) => expect(beirutDate(at)).toBe(want));

  it('accepts a Date', () => expect(beirutDate(new Date('2026-11-30T22:00:00Z'))).toBe('2026-12-01'));

  it('pads the year to four digits (en-CA prints year 99 as "99")', () => {
    const d = new Date(0);
    d.setUTCFullYear(99, 5, 1);
    expect(beirutDate(d)).toBe('0099-06-01');
  });

  it('refuses text that is no timestamp', () => expect(() => beirutDate('2026-11-30')).toThrow(RangeError));
});
