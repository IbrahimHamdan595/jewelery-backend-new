import { describe, expect, it } from 'vitest';
import { FeedValueError, parseGoldapi, parseGoldprice } from '../../../src/core/gold-feed.js';

describe('parseGoldapi', () => {
  it('accepts a number or a decimal string', () => {
    expect(parseGoldapi({ price_gram_24k: 85.18 }).toString()).toBe('85.18');
    expect(parseGoldapi({ price_gram_24k: '85.1234' }).toString()).toBe('85.1234');
  });

  it.each([0, -1, null, 'abc', undefined, '1e400', 99999999.995, 0.004, '0.004', [], Number.NaN, true])('refuses nonsense: %s', (v) => {
    expect(() => parseGoldapi({ price_gram_24k: v })).toThrow(FeedValueError);
  });

  it('refuses a missing key and a non-object body', () => {
    for (const body of [{}, [], null, 'x', 7]) expect(() => parseGoldapi(body)).toThrow(FeedValueError);
  });

  it('accepts the largest value that rounds under 10^8', () => {
    expect(parseGoldapi({ price_gram_24k: '99999999.994' }).toString()).toBe('99999999.994');
  });
});

describe('parseGoldprice', () => {
  it('converts ounces to grams half-even', () => {
    expect(parseGoldprice({ items: [{ xauPrice: 2650.4 }] }).toFixed(2)).toBe('85.21');
    expect(parseGoldprice({ items: [{ xauPrice: 2647.6854375 }] }).toFixed(2)).toBe('85.12');
  });

  it('refuses an empty list, zero, a gram value that stores as 0.00 and a missing price', () => {
    for (const body of [{ items: [] }, { items: [{ xauPrice: 0 }] }, { items: [{ xauPrice: 0.1 }] }, { items: [{}] }, { items: 'x' }, {}]) {
      expect(() => parseGoldprice(body)).toThrow(FeedValueError);
    }
  });
});

describe('the refusal messages name the field', () => {
  const msg = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      expect(e).toBeInstanceOf(FeedValueError);
      expect((e as Error).name).toBe('FeedValueError');
      return (e as Error).message;
    }
    throw new Error('did not throw');
  };
  it('goldapi: not a number, out of range', () => {
    expect(msg(() => parseGoldapi({ price_gram_24k: Number.NaN }))).toBe('price_gram_24k is not a number');
    expect(msg(() => parseGoldapi({ price_gram_24k: 'abc' }))).toBe('price_gram_24k is not a number');
    expect(msg(() => parseGoldapi({ price_gram_24k: 0 }))).toBe('price_gram_24k is out of range');
  });
  it('goldprice: not a number, out of range', () => {
    expect(msg(() => parseGoldprice({ items: [{}] }))).toBe('xauPrice is not a number');
    expect(msg(() => parseGoldprice({ items: [{ xauPrice: 0 }] }))).toBe('xauPrice is out of range');
  });
});
