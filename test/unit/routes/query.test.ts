import { describe, expect, it } from 'vitest';
import { escapeLike, pageOffset, queryBool, queryInt } from '../../../src/routes/query.js';

describe('queryBool', () => {
  it.each(['1', 'true', 'TRUE', 't', 'yes', 'Y', 'on'])('%j is true', (raw) => {
    expect(queryBool(false).parse(raw)).toBe(true);
  });
  it.each(['0', 'false', 'F', 'no', 'n', 'OFF'])('%j is false', (raw) => {
    expect(queryBool(true).parse(raw)).toBe(false);
  });
  it('absent gives the fallback', () => {
    expect(queryBool(true).parse(undefined)).toBe(true);
    expect(queryBool(undefined).parse(undefined)).toBeUndefined();
  });
  it.each([' yes', 'yes ', '', 'maybe', '2'])('%j is bool_parsing', (raw) => {
    const r = queryBool(false).safeParse(raw);
    expect(r.success).toBe(false);
    const i = r.error?.issues[0] as { message: string; params?: unknown };
    expect(i.message).toBe('Input should be a valid boolean, unable to interpret input');
    expect(i.params).toEqual({ pydantic: { type: 'bool_parsing' } });
  });
});

describe('queryInt', () => {
  it('defaults, parses and bounds', () => {
    expect(queryInt(1, 1).parse(undefined)).toBe(1);
    expect(queryInt(1, 1).parse('7')).toBe(7);
    expect(queryInt(1, 1, 5).safeParse('6').success).toBe(false);
    expect(queryInt(1, 1).safeParse('0').success).toBe(false);
    expect(queryInt(1, 1).safeParse('x').success).toBe(false);
  });
});

describe('pageOffset', () => {
  it('multiplies and clamps', () => {
    expect(pageOffset(1, 20)).toBe(0);
    expect(pageOffset(3, 20)).toBe(40);
    expect(pageOffset(1e20, 200)).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('escapeLike', () => {
  it('makes %, _ and backslash literal', () => {
    expect(escapeLike('50%_off\\x')).toBe('50\\%\\_off\\\\x');
    expect(escapeLike('plain')).toBe('plain');
  });
});
