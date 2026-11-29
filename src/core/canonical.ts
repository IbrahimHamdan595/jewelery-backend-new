import { createHash } from 'node:crypto';

export type CanonicalValue = null | boolean | string | number | CanonicalValue[] | { [k: string]: CanonicalValue };

export const GENESIS = 'GENESIS';

// Unicode code point order (UTF-16 default order differs outside the BMP)
function compareCodePoints(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

export function canonicalJson(v: CanonicalValue): string {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new TypeError(`canonicalJson: non-integer number ${String(v)}`);
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v !== 'object') throw new TypeError(`canonicalJson: unsupported ${typeof v}`);
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) throw new TypeError('canonicalJson: class instance');
  const entries = Object.entries(v).sort(([a], [b]) => compareCodePoints(a, b));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
}

const PG_TS = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

export function formatTimestamp(t: Date | string): string {
  if (t instanceof Date) return t.toISOString();
  const m = PG_TS.exec(t);
  if (!m) throw new RangeError(`formatTimestamp: unparseable ${t}`);
  const [, date, time, frac = '', zone = 'Z'] = m;
  if (/[1-9]/.test(frac.slice(3))) throw new RangeError(`formatTimestamp: sub-millisecond digits in ${t}`);
  const offset = zone === 'Z' ? 'Z' : zone.replace(/^([+-]\d{2}):?(\d{2})?$/, (_s, h: string, mm?: string) => `${h}:${mm ?? '00'}`);
  const ms = frac.padEnd(3, '0').slice(0, 3);
  return new Date(`${date}T${time}.${ms}${offset}`).toISOString();
}

export function entryHash(fields: Record<string, CanonicalValue>, prevHash: string): string {
  return createHash('sha256').update(canonicalJson({ ...fields, __prev: prevHash })).digest('hex');
}
