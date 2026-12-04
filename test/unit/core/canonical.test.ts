import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson, entryHash, formatTimestamp, type CanonicalValue } from '../../../src/core/canonical.js';
import { dateTexts, ZONED } from '../../helpers/date-texts.js';

type Vector = { name: string; fields: Record<string, CanonicalValue>; prev: string; canonical: string; sha256: string };
const vectors = JSON.parse(readFileSync(new URL('../../fixtures/hash-vectors.json', import.meta.url), 'utf8')) as Vector[];

describe('canonical', () => {
  it('matches every golden vector', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(5);
    for (const v of vectors) {
      expect(canonicalJson({ ...v.fields, __prev: v.prev }), v.name).toBe(v.canonical);
      expect(entryHash(v.fields, v.prev), v.name).toBe(v.sha256);
    }
  });

  it('rejects non-integer numbers, undefined, Date and Decimal', () => {
    class Decimal {}
    for (const bad of [1.5, NaN, Infinity, undefined, new Date(), new Decimal(), () => 1, 10n]) {
      expect(() => canonicalJson(bad as unknown as CanonicalValue)).toThrow(TypeError);
    }
  });

  it('a sparse array hole is rejected like undefined', () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(() => canonicalJson([1, , 3] as unknown as CanonicalValue)).toThrow('canonicalJson: unsupported undefined');
  });

  it('sorts a key before its longer extension', () => {
    expect(canonicalJson({ ab: 1, a: 2 })).toBe('{"a":2,"ab":1}');
  });

  it('accepts null-prototype objects', () => {
    expect(canonicalJson(Object.assign(Object.create(null) as object, { a: 1 }) as CanonicalValue)).toBe('{"a":1}');
  });

  it('formatTimestamp normalises Postgres text', () => {
    expect(formatTimestamp('2026-11-29 10:00:00.123+00')).toBe('2026-11-29T10:00:00.123Z');
    expect(formatTimestamp('2026-11-29 12:00:00+02')).toBe('2026-11-29T10:00:00.000Z');
    expect(formatTimestamp('2026-11-29 10:00:00.12+00')).toBe('2026-11-29T10:00:00.120Z');
    expect(formatTimestamp('2026-11-29 10:00:00.123000+00')).toBe('2026-11-29T10:00:00.123Z');
    expect(formatTimestamp('2026-11-29 15:30:00-05:30')).toBe('2026-11-29T21:00:00.000Z');
    expect(formatTimestamp('2026-11-29T10:00:00.5Z')).toBe('2026-11-29T10:00:00.500Z');
    expect(formatTimestamp(new Date('2026-11-29T10:00:00.123Z'))).toBe('2026-11-29T10:00:00.123Z');
  });

  it('formatTimestamp carries offsets across day, month and year boundaries', () => {
    expect(formatTimestamp('2026-11-29 12:00:00+05:45')).toBe('2026-11-29T06:15:00.000Z');
    expect(formatTimestamp('2026-11-29 00:10:00+05:45')).toBe('2026-11-28T18:25:00.000Z');
    expect(formatTimestamp('2026-01-01 00:30:00+02')).toBe('2025-12-31T22:30:00.000Z');
    expect(formatTimestamp('2025-12-31 23:30:00-02:00')).toBe('2026-01-01T01:30:00.000Z');
  });

  it('formatTimestamp accepts offsets with and without a colon or minutes', () => {
    expect(formatTimestamp('2026-11-29 10:00:00+0530')).toBe('2026-11-29T04:30:00.000Z');
    expect(formatTimestamp('2026-11-29 10:00:00+05:30')).toBe('2026-11-29T04:30:00.000Z');
    expect(formatTimestamp('2026-11-29 10:00:00+05')).toBe('2026-11-29T05:00:00.000Z');
    expect(formatTimestamp('2026-11-29 10:00:00Z')).toBe('2026-11-29T10:00:00.000Z');
  });

  it('formatTimestamp always tells Date the zone, so the server zone never shifts a stamp', () => {
    const texts = dateTexts(() => ['2026-11-29T10:00:00.5Z', '2026-11-29 12:00:00+02'].map((t) => formatTimestamp(t)));
    expect(texts).toHaveLength(2);
    for (const t of texts) expect(t).toMatch(ZONED);
  });

  it('formatTimestamp refuses text around the timestamp, and says what it refused', () => {
    expect(() => formatTimestamp('x2026-11-29 10:00:00+00')).toThrow('formatTimestamp: unparseable x2026-11-29 10:00:00+00');
    expect(() => formatTimestamp('2026-11-29 10:00:00+00x')).toThrow(RangeError);
    expect(() => formatTimestamp('2026-11-29 10:00:00')).toThrow(RangeError);
    expect(() => formatTimestamp('2026-11-29 10:00:00+0')).toThrow(RangeError);
    expect(() => formatTimestamp('2026-11-29 10:00:00.1234567+00')).toThrow('sub-millisecond digits in 2026-11-29 10:00:00.1234567+00');
  });

  it('canonicalJson errors name the problem', () => {
    expect(() => canonicalJson(1.5)).toThrow('canonicalJson: non-integer number 1.5');
    expect(() => canonicalJson(undefined as never)).toThrow('canonicalJson: unsupported undefined');
    expect(() => canonicalJson((() => 1) as never)).toThrow('canonicalJson: unsupported function');
    expect(() => canonicalJson(new Date() as never)).toThrow('canonicalJson: class instance');
  });

  it('formatTimestamp refuses sub-millisecond digits', () => {
    expect(() => formatTimestamp('2026-11-29 10:00:00.123456+00')).toThrow(RangeError);
  });

  it('formatTimestamp refuses unparseable text', () => {
    expect(() => formatTimestamp('yesterday')).toThrow(RangeError);
  });
});
