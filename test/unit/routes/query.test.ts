import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { dateField } from '../../../src/core/fields.js';
import { pageOffset, queryBool, queryInt, requiredQueryInt } from '../../../src/routes/query.js';
import { escapeLike } from '../../../src/core/fields.js';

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

const issue = (schema: z.ZodType, input: unknown) => {
  const r = schema.safeParse(input);
  if (r.success) throw new Error(`expected a refusal, got ${JSON.stringify(r.data)}`);
  const i = r.error.issues[0] as { message: string; path: PropertyKey[]; params?: { pydantic?: unknown } };
  return { message: i.message, path: i.path, pydantic: i.params?.pydantic };
};

describe('requiredQueryInt', () => {
  const month = z.object({ month: requiredQueryInt(1, 12) });
  it('absent is missing, Field required', () => {
    expect(issue(month, {})).toEqual({ message: 'Field required', path: ['month'], pydantic: { type: 'missing' } });
  });
  it('parses and bounds like queryInt', () => {
    expect(month.parse({ month: '6' })).toEqual({ month: 6 });
    expect(issue(month, { month: '13' })).toMatchObject({ pydantic: { type: 'less_than_equal', ctx: { le: 12 } } });
    expect(issue(month, { month: '0' })).toMatchObject({ pydantic: { type: 'greater_than_equal', ctx: { ge: 1 } } });
    expect(issue(month, { month: 'x' })).toMatchObject({ pydantic: { type: 'int_parsing' } });
  });
  it('queryInt keeps its fallback for an absent value', () => {
    expect(z.object({ page: queryInt(1, 1) }).parse({})).toEqual({ page: 1 });
  });
});

describe('dateField as a query parameter', () => {
  const q = z.object({ as_of: dateField });
  it('absent is missing, Field required', () => {
    expect(issue(q, {})).toEqual({ message: 'Field required', path: ['as_of'], pydantic: { type: 'missing' } });
  });
  it('a bad month reads Pydantic\'s month text', () => {
    expect(issue(q, { as_of: '2026-13-01' })).toMatchObject({
      message: 'Input should be a valid date or datetime, month value is outside expected range of 1-12',
      pydantic: { type: 'date_from_datetime_parsing' },
    });
  });
  it('year 0 reads the year-0 message, not a Postgres 500', () => {
    expect(issue(q, { as_of: '0000-01-01' })).toEqual({
      message: 'Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range',
      path: ['as_of'],
      pydantic: { type: 'date_parsing', ctx: { error: 'year 0 is out of range' } },
    });
  });
  it('a good date passes through', () => expect(q.parse({ as_of: '2026-11-15' })).toEqual({ as_of: '2026-11-15' }));
});
