// timestamptz as Postgres prints it in any session zone: "2026-12-01 12:00:00.123+02", "... 15:45:00+05:45"
const PG_TIMESTAMPTZ = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|([+-]\d{2})(?::?(\d{2}))?)$/;

/** The UTC instant to the second, and Python's fraction: six digits when there is one, nothing when it is zero. */
function utc(pgText: string): { seconds: string; fraction: string } {
  const m = PG_TIMESTAMPTZ.exec(pgText);
  if (!m) throw new RangeError(`not a timestamptz: ${pgText}`);
  const [, date, time, frac = '', hours, minutes = '00'] = m;
  const offset = hours ? `${hours}:${minutes}` : 'Z';
  const seconds = new Date(`${date}T${time}${offset}`).toISOString().slice(0, 19);
  const micros = frac.padEnd(6, '0');
  return { seconds, fraction: /[1-9]/.test(micros) ? `.${micros}` : '' };
}

/** Python's datetime.isoformat() of a UTC value, as hand-built FastAPI responses carry it: "2026-12-01T10:00:00.123000+00:00". */
export function isoformat(pgText: string): string {
  const { seconds, fraction } = utc(pgText);
  return `${seconds}${fraction}+00:00`;
}

/** Pydantic's JSON for a UTC datetime in a response model: "2026-12-01T10:00:00.123000Z". */
export function pydanticJson(pgText: string): string {
  const { seconds, fraction } = utc(pgText);
  return `${seconds}${fraction}Z`;
}

/** pydanticJson of a nullable column. */
export const pydanticJsonOrNull = (v: string | null): string | null => (v === null ? null : pydanticJson(v));

// Date.UTC maps years 0-99 to 1900-1999; setUTCFullYear does not (Ruling 23).
export function calendarDate(y: number, m: number, d: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date;
}

// shortcut: trusts field ranges (25:00 and +25:00 roll over); client text must pass parseAckInstant first. Upgrade if another route feeds it client text.
/** Microseconds since the epoch of a Postgres or ISO timestamptz text (up to 6 fraction digits). A zone-less or 7-digit text throws. */
export function epochMicros(text: string): number {
  const m = PG_TIMESTAMPTZ.exec(text);
  if (!m) throw new RangeError(`not a timestamptz: ${text}`);
  const [, date, time, frac = '', hours, minutes = '00'] = m;
  const [y, mo, d] = (date as string).split('-').map(Number) as [number, number, number];
  const [h, mi, s] = (time as string).split(':').map(Number) as [number, number, number];
  const sign = hours?.startsWith('-') ? -1 : 1;
  const offsetSeconds = hours ? sign * (Math.abs(Number(hours)) * 3600 + Number(minutes) * 60) : 0;
  const at = calendarDate(y, mo, d);
  at.setUTCHours(h, mi, s);
  const seconds = at.getTime() / 1000 - offsetSeconds;
  return seconds * 1e6 + Number(frac.padEnd(6, '0'));
}
