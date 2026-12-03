import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { localMidnightUtc, parseCalendarFilter, resolveRange } from '../../../src/core/daterange.js';

const r = (start: string, end: string) => ({ start, end });

describe('resolveRange', () => {
  it('winter day is UTC+2', () => {
    expect(resolveRange('day', '2026-01-15')).toEqual(r('2026-01-14T22:00:00.000Z', '2026-01-15T22:00:00.000Z'));
  });
  it('summer day is UTC+3', () => {
    expect(resolveRange('day', '2026-07-15')).toEqual(r('2026-07-14T21:00:00.000Z', '2026-07-15T21:00:00.000Z'));
  });
  it('a 1 AM Beirut sale buckets into the local day', () => {
    const sale = '2026-01-14T23:00:00.000Z'; // 01:00 on the 15th in Beirut
    const { start, end } = resolveRange('day', '2026-01-15');
    expect(sale >= start && sale < end).toBe(true);
    const prev = resolveRange('day', '2026-01-14');
    expect(sale >= prev.end).toBe(true);
  });
  it('adjacent days are contiguous', () => {
    expect(resolveRange('day', '2026-01-15').end).toBe(resolveRange('day', '2026-01-16').start);
    expect(resolveRange('day', '2025-10-25').end).toBe(resolveRange('day', '2025-10-26').start);
  });
  it('month spans the local month', () => {
    expect(resolveRange('month', '2026-02-10')).toEqual(r('2026-01-31T22:00:00.000Z', '2026-02-28T22:00:00.000Z'));
  });
  it('December rolls into the next year', () => {
    expect(resolveRange('month', '2025-12-01')).toEqual(r('2025-11-30T22:00:00.000Z', '2025-12-31T22:00:00.000Z'));
  });
  it('year spans the local year', () => {
    expect(resolveRange('year', '2026-06-01')).toEqual(r('2025-12-31T22:00:00.000Z', '2026-12-31T22:00:00.000Z'));
  });
  it('dispatch', () => {
    for (const g of ['day', 'month', 'year']) expect(resolveRange(g, '2026-03-05').start).toBe(parseCalendarFilter(g, '2026-03-05')?.start);
  });
  it('unknown granularity throws', () => {
    expect(() => resolveRange('week', '2026-01-15')).toThrow(new RangeError("unknown granularity 'week'; expected day|month|year"));
  });
  it('spring-forward day 2025-03-30 starts at 2025-03-29T22:00:00.000Z and ends at 2025-03-30T21:00:00.000Z', () => {
    expect(resolveRange('day', '2025-03-30')).toEqual(r('2025-03-29T22:00:00.000Z', '2025-03-30T21:00:00.000Z'));
  });
  it('fall-back day 2025-10-25 spans 25 hours: 2025-10-24T21:00Z to 2025-10-25T22:00Z', () => {
    const range = resolveRange('day', '2025-10-25');
    expect(range).toEqual(r('2025-10-24T21:00:00.000Z', '2025-10-25T22:00:00.000Z'));
  });
  it('a rate at 2024-12-31T22:30Z falls inside Beirut year 2025', () => {
    const { start, end } = resolveRange('year', '2025-01-01');
    const at = '2024-12-31T22:30:00.000Z';
    expect(at >= start && at < end).toBe(true);
  });
  it('Ruling 23: day 0050-01-01 starts at the LMT-based 0049-12-31T21:38:00.000Z', () => {
    expect(resolveRange('day', '0050-01-01').start).toBe('0049-12-31T21:38:00.000Z');
    expect(localMidnightUtc('0050-01-01')).toBe('0049-12-31T21:38:00.000Z');
  });
  it('a zone at GMT+0 yields offset 0', () => {
    expect(localMidnightUtc('2026-01-15', 'UTC')).toBe('2026-01-15T00:00:00.000Z');
  });
});

describe('the zone offset, read from Intl', () => {
  const withName = (value: string | null) =>
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
      return { formatToParts: () => (value === null ? [] : [{ type: 'timeZoneName', value }]) };
    } as never);
  const midnight = (name: string | null, tz: string) => {
    const spy = withName(name);
    try {
      return localMidnightUtc('2026-01-15', tz);
    } finally {
      spy.mockRestore();
    }
  };
  it('a zone west of Greenwich is subtracted; one with a half hour is exact', () => {
    expect(localMidnightUtc('2026-01-15', 'America/New_York')).toBe('2026-01-15T05:00:00.000Z');
    expect(localMidnightUtc('2026-01-15', 'Asia/Kolkata')).toBe('2026-01-14T18:30:00.000Z');
  });
  it('builds one formatter per zone', () => {
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      localMidnightUtc('2026-01-15', 'Europe/Paris');
      localMidnightUtc('2026-01-16', 'Europe/Paris');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
  it('a bare GMT, or no zone-name part at all, is offset 0', () => {
    expect(midnight('GMT', 'Mock/Bare')).toBe('2026-01-15T00:00:00.000Z');
    expect(midnight(null, 'Mock/NoPart')).toBe('2026-01-15T00:00:00.000Z');
    expect(midnight('GMT+02:00', 'Mock/Plus')).toBe('2026-01-14T22:00:00.000Z');
    expect(midnight('GMT-03:30', 'Mock/Minus')).toBe('2026-01-15T03:30:00.000Z');
  });
  it.each(['xGMT+02:00', 'GMT+02:00x', 'GMT+2', 'weird'])('refuses the name %j and says which', (name) => {
    expect(() => midnight(name, `Mock/${name}`)).toThrow(`unparseable offset '${name}' for Mock/${name}`);
  });
});

describe('parseCalendarFilter', () => {
  it.each([['', ''], ['day', ''], ['', '2025-01-01']])('(%j, %j) is null', (g, d) => {
    expect(parseCalendarFilter(g, d)).toBeNull();
  });
  const err = (g: string, d: string) => {
    try { parseCalendarFilter(g, d); } catch (e) { return e as HttpError; }
    throw new Error('did not throw');
  };
  it.each(['2025-02-30', '20250330', '2025-W10-1', '0000-01-01', '2025-13-01', '2025-1-01', '2025-01-011', '02025-01-01', ' 2025-01-01'])('rejects %s', (d) => {
    const e = err('day', d);
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(422);
    expect(e.detail).toBe(`Invalid date '${d}'; expected YYYY-MM-DD`);
  });
  it('year 1 is the first valid year', () => {
    expect(parseCalendarFilter('day', '0001-01-01')).not.toBeNull();
  });
  it('accepts a leap day', () => {
    expect(parseCalendarFilter('day', '2024-02-29')).not.toBeNull();
  });
  it('unknown granularity is a 422', () => {
    const e = err('week', '2025-01-01');
    expect([e.status, e.detail]).toEqual([422, "unknown granularity 'week'; expected day|month|year"]);
  });
  it('a bad date wins over a bad granularity', () => {
    expect(err('week', '2025-02-30').detail).toBe("Invalid date '2025-02-30'; expected YYYY-MM-DD");
  });
  it.each([['year', '9999-06-01'], ['month', '9999-12-01'], ['day', '9999-12-31']])('%s at the top of year 9999 is out of range', (g, d) => {
    const e = err(g, d);
    expect([e.status, e.detail]).toEqual([422, 'year 10000 is out of range']);
  });
  it('9999-12-30 day is fine', () => {
    expect(parseCalendarFilter('day', '9999-12-30')).not.toBeNull();
  });
});
