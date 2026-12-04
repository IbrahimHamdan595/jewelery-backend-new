import { describe, expect, it } from 'vitest';
import { fieldDiff } from '../../../src/core/field-diff.js';

const money = new Set(['price']);

describe('fieldDiff', () => {
  it('returns only changed fields', () => {
    expect(fieldDiff({ a: 'x', b: 'y' }, { a: 'x', b: 'z' })).toEqual({ b: { from: 'y', to: 'z' } });
  });
  it('empty when nothing changed', () => {
    expect(fieldDiff({ a: 'x', b: true }, { a: 'x', b: true })).toEqual({});
  });
  it('key added is from null', () => {
    expect(fieldDiff({}, { a: 'x' })).toEqual({ a: { from: null, to: 'x' } });
  });
  it('key removed is to null', () => {
    expect(fieldDiff({ a: 'x' }, {})).toEqual({ a: { from: 'x', to: null } });
  });
  it("decimals compared by value: '11' vs '11.00' is no change", () => {
    expect(fieldDiff({ price: '11' }, { price: '11.00' }, money)).toEqual({});
    expect(fieldDiff({ price: '11' }, { price: '11.00' })).toEqual({ price: { from: '11', to: '11.00' } });
  });
  it('a changed decimal keeps both strings', () => {
    expect(fieldDiff({ price: '11.00' }, { price: '12.50' }, money)).toEqual({ price: { from: '11.00', to: '12.50' } });
  });
  it('null to value', () => {
    expect(fieldDiff({ a: null }, { a: 'x' })).toEqual({ a: { from: null, to: 'x' } });
  });
  it('bool flip', () => {
    expect(fieldDiff({ on: true }, { on: false })).toEqual({ on: { from: true, to: false } });
  });
  it('multiple changes aggregated', () => {
    expect(fieldDiff({ a: '1', b: true, c: 'same' }, { a: '2', b: false, c: 'same', d: 'new' })).toEqual({
      a: { from: '1', to: '2' },
      b: { from: true, to: false },
      d: { from: null, to: 'new' },
    });
  });
  it("a byValue key: null vs '0.00' is a change", () => {
    expect(fieldDiff({ price: null }, { price: '0.00' }, money)).toEqual({ price: { from: null, to: '0.00' } });
    expect(fieldDiff({ price: null }, { price: null }, money)).toEqual({});
  });
});

describe('fieldDiff deep values', () => {
  const photo = (isHero: boolean) => [{ url: 'https://x.test/a.jpg', isHero, order: 0 }];
  it('arrays compared deeply', () => {
    expect(fieldDiff({ photos: photo(false) }, { photos: photo(true) })).toEqual({
      photos: { from: photo(false), to: photo(true) },
    });
  });
  it('an equal array is no change', () => {
    expect(fieldDiff({ photos: photo(true) }, { photos: photo(true) })).toEqual({});
  });
  it('integers compared by value', () => {
    expect(fieldDiff({ n: 5 }, { n: 5 })).toEqual({});
    expect(fieldDiff({ n: 5 }, { n: 6 })).toEqual({ n: { from: 5, to: 6 } });
  });
});
