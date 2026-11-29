import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson, entryHash, formatTimestamp, type CanonicalValue } from '../../../src/core/canonical.js';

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

  it('formatTimestamp refuses sub-millisecond digits', () => {
    expect(() => formatTimestamp('2026-11-29 10:00:00.123456+00')).toThrow(RangeError);
  });

  it('formatTimestamp refuses unparseable text', () => {
    expect(() => formatTimestamp('yesterday')).toThrow(RangeError);
  });
});
