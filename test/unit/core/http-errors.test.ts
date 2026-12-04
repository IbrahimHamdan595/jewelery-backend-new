import { describe, expect, it } from 'vitest';
import { echoedInput, emailReason, pydanticParams, RateLimitedError, toPydantic } from '../../../src/core/http-errors.js';

describe('echoedInput', () => {
  it('echoes a plain value under ordinary keys, falsy values included', () => {
    expect(echoedInput('body', 'a@b.co', ['email'])).toBe('a@b.co');
    expect(echoedInput('query', 0, ['page'])).toBe(0);
    expect(echoedInput('query', '', ['q'])).toBe('');
    expect(echoedInput('body', false, ['flag'])).toBe(false);
  });

  it('an absent value is null', () => {
    expect(echoedInput('body', undefined, ['x'])).toBeNull();
  });

  it.each(['password', 'new_password', 'current_password', 'api_token', 'client_secret', 'Authorization', 'set_cookie'])('never under %s', (k) => {
    expect(echoedInput('body', 'x', [k])).toBeNull();
  });

  it('a secret-looking key anywhere on the path hides the value', () => {
    expect(echoedInput('body', 't0', ['tokens', 0])).toBeNull();
    expect(echoedInput('body', 'x', ['passwords', 'old', 'value'])).toBeNull();
  });

  it('objects and arrays never echo: they may hold a secret', () => {
    expect(echoedInput('body', { password: 'x' }, [])).toBeNull();
    expect(echoedInput('body', ['a'], ['items'])).toBeNull();
    expect(echoedInput('query', {}, ['filter'])).toBeNull();
  });

  it('headers and cookies never echo, whatever the key', () => {
    expect(echoedInput('headers', 'x', ['x-custom'])).toBeNull();
    expect(echoedInput('cookies', 'x', ['sid'])).toBeNull();
  });
});

describe('toPydantic', () => {
  const fallback = { type: 'zod_code', msg: 'Zod message' };

  it('an absent field is "missing", whatever type was expected', () => {
    expect(toPydantic({ code: 'invalid_type', expected: 'string' }, fallback, undefined)).toEqual({ type: 'missing', msg: 'Field required' });
    expect(toPydantic({ code: 'invalid_type', expected: 'object' }, fallback, undefined)).toEqual({ type: 'missing', msg: 'Field required' });
  });

  it('a present value of the wrong type is string_type; a body that is no object is model_attributes_type', () => {
    const stringType = { type: 'string_type', msg: 'Input should be a valid string' };
    expect(toPydantic({ code: 'invalid_type', expected: 'string' }, fallback, 5)).toEqual(stringType);
    expect(toPydantic({ code: 'invalid_type', expected: 'string' }, fallback, null)).toEqual(stringType);
    expect(toPydantic({ code: 'invalid_type', expected: 'object' }, fallback, [1])).toEqual({
      type: 'model_attributes_type',
      msg: 'Input should be a valid dictionary or object to extract fields from',
    });
  });

  it("an expected type with no mapping yet keeps Zod's words", () => {
    expect(toPydantic({ code: 'invalid_type', expected: 'number' }, fallback, 'x')).toEqual(fallback);
  });

  it('an invalid email is value_error, with the reason in msg and ctx', () => {
    const reason = 'The part after the @-sign is not valid. It should have a period.';
    expect(toPydantic({ code: 'invalid_format', format: 'email' }, fallback, 'a@b')).toEqual({
      type: 'value_error',
      msg: `value is not a valid email address: ${reason}`,
      ctx: { reason },
    });
  });

  it('only an invalid_format issue is read as an email complaint', () => {
    expect(toPydantic({ code: 'custom', format: 'email' }, fallback, 'a@b')).toEqual(fallback);
  });

  it('the period is looked for after the @-sign only', () => {
    expect(emailReason('a.@c')).toBe('The part after the @-sign is not valid. It should have a period.');
    expect(emailReason('a.b@c')).toBe('The part after the @-sign is not valid. It should have a period.');
    expect(emailReason('a@b.c')).toBe('The email address is not valid.');
    expect(emailReason(5)).toBe('An email address must have an @-sign.');
  });

  it('a rate-limit error carries its name and slowapi message', () => {
    const e = new RateLimitedError('5 per 1 minute');
    expect(e.name).toBe('RateLimitedError');
    expect(e.message).toBe('Rate limit exceeded: 5 per 1 minute');
  });

  it("another format keeps Zod's words", () => {
    expect(toPydantic({ code: 'invalid_format', format: 'uuid' }, fallback, 'x')).toEqual(fallback);
  });

  it('a custom issue with Pydantic params reads as Pydantic, with ctx only when given', () => {
    expect(toPydantic({ code: 'custom', params: pydanticParams('greater_than_equal', { ge: 1 }) }, { type: 'custom', msg: 'Input should be greater than or equal to 1' }, '0')).toEqual({
      type: 'greater_than_equal',
      msg: 'Input should be greater than or equal to 1',
      ctx: { ge: 1 },
    });
    expect(toPydantic({ code: 'custom', params: pydanticParams('int_parsing') }, { type: 'custom', msg: 'm' }, 'x')).toEqual({ type: 'int_parsing', msg: 'm' });
  });

  it('anything else, or no issue at all, keeps the fallback', () => {
    expect(toPydantic({ code: 'too_small' }, fallback, 'x')).toEqual(fallback);
    expect(toPydantic({ code: 'custom', params: {} }, fallback, 'x')).toEqual(fallback);
    expect(toPydantic(undefined, fallback, 'x')).toEqual(fallback);
  });
});

describe('emailReason', () => {
  it.each([
    ['x', 'An email address must have an @-sign.'],
    ['', 'An email address must have an @-sign.'],
    ['@b.co', 'There must be something before the @-sign.'],
    ['a@', 'There must be something after the @-sign.'],
    [' a@ ', 'There must be something after the @-sign.'],
    ['a@b', 'The part after the @-sign is not valid. It should have a period.'],
    ['a@b.c', 'The email address is not valid.'],
    [5, 'An email address must have an @-sign.'],
  ])('%j → %s', (raw, reason) => {
    expect(emailReason(raw)).toBe(reason);
  });
});

describe('toPydantic: boolean and enum', () => {
  const fallback = { type: 'zod_code', msg: 'Zod message' };

  it('boolean type issue reads bool_type', () => {
    expect(toPydantic({ code: 'invalid_type', expected: 'boolean' }, fallback, 'yes')).toEqual({
      type: 'bool_type',
      msg: 'Input should be a valid boolean',
    });
    expect(toPydantic({ code: 'invalid_type', expected: 'boolean' }, fallback, undefined).type).toBe('missing');
  });

  it('enum issue lists the values the Pydantic way', () => {
    expect(toPydantic({ code: 'invalid_value', values: ['A', 'B'] }, fallback, 'x')).toEqual({
      type: 'enum',
      msg: "Input should be 'A' or 'B'",
      ctx: { expected: "'A' or 'B'" },
    });
    expect(toPydantic({ code: 'invalid_value', values: ['A', 'B', 'C'] }, fallback, 'x')).toEqual({
      type: 'enum',
      msg: "Input should be 'A', 'B' or 'C'",
      ctx: { expected: "'A', 'B' or 'C'" },
    });
    expect(toPydantic({ code: 'invalid_value', values: ['A'] }, fallback, 'x').msg).toBe("Input should be 'A'");
  });

  it('a missing required enum field reads missing, not enum', () => {
    expect(toPydantic({ code: 'invalid_value', values: ['A', 'B'] }, fallback, undefined).type).toBe('missing');
  });
});

describe('toPydantic: list', () => {
  it('a non-array where a list is expected reads list_type', () => {
    const fallback = { type: 'zod_code', msg: 'Zod message' };
    expect(toPydantic({ code: 'invalid_type', expected: 'array' }, fallback, 'x')).toEqual({ type: 'list_type', msg: 'Input should be a valid list' });
    expect(toPydantic({ code: 'invalid_type', expected: 'array' }, fallback, undefined).type).toBe('missing');
  });
});
