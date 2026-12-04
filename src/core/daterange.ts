import { epochMicros } from './datetime-out.js';
import { HttpError } from './http-errors.js';

export const BEIRUT_TZ = 'Asia/Beirut';

export type UtcRange = { start: string; end: string };

const formatters = new Map<string, Intl.DateTimeFormat>();

// Date.UTC maps years 0-99 to 1900-1999; setUTCFullYear does not (Ruling 23).
function calendarDate(y: number, m: number, d: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date;
}

function offsetMinutes(utcMs: number, tz: string): number {
  let fmt = formatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' });
    formatters.set(tz, fmt);
  }
  const name = fmt.formatToParts(new Date(utcMs)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(name);
  if (!m) throw new Error(`unparseable offset '${name}' for ${tz}`);
  if (!m[1]) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

function parts(isoDate: string): [number, number, number] {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return [y, m, d];
}

export function localMidnightUtc(isoDate: string, tz = BEIRUT_TZ): string {
  const guess = calendarDate(...parts(isoDate)).getTime();
  const off1 = offsetMinutes(guess, tz);
  const off2 = offsetMinutes(guess - off1 * 60_000, tz);
  // spring-forward gap (Beirut changes at 00:00): no local midnight exists; zoneinfo's fold=0 uses the offset in force before the change
  return new Date(guess - (off1 === off2 ? off1 : off2) * 60_000).toISOString();
}

export function resolveRange(granularity: string, anchor: string, tz = BEIRUT_TZ): UtcRange {
  const [y, m, d] = parts(anchor);
  let start: [number, number, number];
  let end: [number, number, number];
  if (granularity === 'day') {
    start = [y, m, d];
    end = [y, m, d + 1];
  } else if (granularity === 'month') {
    start = [y, m, 1];
    end = [y, m + 1, 1];
  } else if (granularity === 'year') {
    start = [y, 1, 1];
    end = [y + 1, 1, 1];
  } else {
    throw new RangeError(`unknown granularity '${granularity}'; expected day|month|year`);
  }
  const endDate = calendarDate(...end);
  if (endDate.getUTCFullYear() > 9999) throw new RangeError('year 10000 is out of range');
  const iso = (dt: Date) => dt.toISOString().slice(0, 10);
  return {
    start: localMidnightUtc(iso(calendarDate(...start)), tz),
    end: localMidnightUtc(iso(endDate), tz),
  };
}

export const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

export function isCalendarDate(date: string): boolean {
  if (!DATE_SHAPE.test(date)) return false;
  const [y, m, d] = parts(date);
  if (y < 1) return false;
  const dt = calendarDate(y, m, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseCalendarFilter(granularity: string, date: string, tz = BEIRUT_TZ): UtcRange | null {
  if (!granularity || !date) return null;
  if (!isCalendarDate(date)) throw new HttpError(422, `Invalid date '${date}'; expected YYYY-MM-DD`);
  try {
    return resolveRange(granularity, date, tz);
  } catch (e) {
    if (e instanceof RangeError) {
      // shortcut: Python's repr quoting only for plain values; a value with a quote or backslash prints differently. Upgrade if a client ever sends one.
      throw new HttpError(422, e.message);
    }
    throw e;
  }
}

const BEIRUT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: BEIRUT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** The Beirut calendar day (YYYY-MM-DD) of an instant: a Date, an ISO instant or Postgres timestamptz text (G9). */
export function beirutDate(at: Date | string): string {
  const ms = typeof at === 'string' ? Math.floor(epochMicros(at) / 1000) : at.getTime();
  const p = Object.fromEntries(BEIRUT_DAY.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${String(p.year).padStart(4, '0')}-${p.month}-${p.day}`;
}
