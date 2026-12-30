import { describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import type { z } from 'zod';
import { dateField, decimalString, decimalTextWith, emailField, httpUrlField, instantField, INT4_MAX, intField, maxChars, minChars, parseChoice, parseInstant, passwordField, textField } from '../../../src/core/fields.js';

const vat = { precision: 5, scale: 2, ge: 0, le: 100 };
const money = { precision: 10, scale: 2 };

function issueOf(schema: z.ZodType, input: unknown) {
  const r = schema.safeParse(input);
  if (r.success) throw new Error(`expected a refusal, got ${JSON.stringify(r.data)}`);
  const i = r.error.issues[0] as { message: string; params?: { pydantic?: unknown } };
  return { message: i.message, pydantic: i.params?.pydantic };
}

describe('decimalString', () => {
  it.each([
    [vat, '11', '11.00'],
    [vat, '11.5', '11.50'],
    [vat, '11.500', '11.50'],
    [vat, '.5', '0.50'],
    [vat, '5.', '5.00'],
    [vat, '-0', '0.00'],
    [vat, '100', '100.00'],
    [vat, 12.5, '12.50'],
    [{ precision: 18, scale: 2, gt: 0 }, 90000, '90000.00'],
    [money, '99999999.99', '99999999.99'],
  ])('accepts and normalises %j %j', (rule, input, out) => {
    expect(decimalString(rule).parse(input)).toBe(out);
  });

  it.each(['', ' 11', '11 ', '+1', '1e3', '1E3', '0x10', 'NaN', 'Infinity', '-Infinity', '1_000', '1,5', '١١', '--1', '.', '-', 0.1234567890123456, NaN, Infinity])(
    'refuses the look-alike %j as decimal_parsing',
    (input) => {
      expect(issueOf(decimalString(vat), input)).toEqual({
        message: 'Input should be a valid decimal',
        pydantic: { type: 'decimal_parsing' },
      });
    },
  );

  it.each([true, {}, [], null])('refuses %j as decimal_type', (input) => {
    expect(issueOf(decimalString(vat), input)).toEqual({
      message: 'Decimal input should be an integer, float, string or Decimal object',
      pydantic: { type: 'decimal_type' },
    });
  });

  it('undefined is missing', () => {
    expect(issueOf(decimalString(vat), undefined)).toEqual({ message: 'Field required', pydantic: { type: 'missing' } });
  });

  it.each([
    [vat, '1000', 'Input should be less than or equal to 100', { type: 'less_than_equal', ctx: { le: 100 } }],
    [vat, '-0.01', 'Input should be greater than or equal to 0', { type: 'greater_than_equal', ctx: { ge: 0 } }],
    [{ precision: 18, scale: 2, gt: 0 }, '0', 'Input should be greater than 0', { type: 'greater_than', ctx: { gt: 0 } }],
    [{ precision: 18, scale: 2, gt: 0 }, '-0', 'Input should be greater than 0', { type: 'greater_than', ctx: { gt: 0 } }],
  ])('bounds come first: %j %j', (rule, input, message, pydantic) => {
    expect(issueOf(decimalString(rule), input)).toEqual({ message, pydantic });
  });

  it('too many places', () => {
    expect(issueOf(decimalString(vat), '11.005')).toEqual({
      message: 'Decimal input should have no more than 2 decimal places',
      pydantic: { type: 'decimal_max_places', ctx: { decimal_places: 2 } },
    });
    expect(issueOf(decimalString({ precision: 5, scale: 1 }), '1.25').message).toBe('Decimal input should have no more than 1 decimal place');
  });

  it('too many whole digits', () => {
    expect(issueOf(decimalString(money), '100000000')).toEqual({
      message: 'Decimal input should have no more than 8 digits before the decimal point',
      pydantic: { type: 'decimal_whole_digits', ctx: { whole_digits: 8 } },
    });
    expect(issueOf(decimalString({ precision: 3, scale: 2 }), '10').message).toBe(
      'Decimal input should have no more than 1 digit before the decimal point',
    );
  });

  it('a fraction with several digits and no integer part reads whole', () => {
    expect(decimalString(money).parse('.55')).toBe('0.55');
    expect(decimalString(money).parse('-.55')).toBe('-0.55');
  });

  it('a JSON number of exactly 15 significant digits is exact and accepted', () => {
    expect(decimalString({ precision: 15, scale: 0 }).parse(123456789012345)).toBe('123456789012345');
  });

  it('a value under 1 has no whole digits to count', () => {
    expect(decimalString({ precision: 2, scale: 2 }).parse('0.5')).toBe('0.50');
  });
});

describe('emailField', () => {
  it('trims and lower-cases', () => {
    expect(emailField.parse('  Sara@Gmail.COM ')).toBe('sara@gmail.com');
    expect(emailField.parse('owner@example.test')).toBe('owner@example.test');
  });

  it('accepts 254 characters and refuses 255', () => {
    // z.email caps the local part at 64, so the length comes from the domain: three 61-character labels plus a tail
    const domain = (n: number) => `${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(61)}.${'e'.repeat(n)}`;
    const a254 = `a@${domain(254 - 2 - 61 * 3 - 3)}`;
    const a255 = `a@${domain(255 - 2 - 61 * 3 - 3)}`;
    expect([a254.length, a255.length]).toEqual([254, 255]);
    expect(emailField.safeParse(a254).success).toBe(true);
    expect(issueOf(emailField, a255)).toEqual({
      message: 'value is not a valid email address: The email address is too long.',
      pydantic: { type: 'value_error', ctx: { reason: 'The email address is too long.' } },
    });
  });
});

describe('minChars and passwordField', () => {
  it('counts code points', () => {
    expect(minChars(8).safeParse('😀'.repeat(8)).success).toBe(true);
    expect(issueOf(minChars(8), 'short')).toEqual({
      message: 'String should have at least 8 characters',
      pydantic: { type: 'string_too_short', ctx: { min_length: 8 } },
    });
  });

  it('passwordField refuses a NUL and a short password', () => {
    expect(passwordField.safeParse('longenough').success).toBe(true);
    expect(issueOf(passwordField, 'pass\0word1')).toEqual({
      message: 'Value error, password must not contain NUL characters',
      pydantic: { type: 'value_error' },
    });
    expect(issueOf(passwordField, 'short').pydantic).toEqual({ type: 'string_too_short', ctx: { min_length: 8 } });
  });
});

describe('textField', () => {
  it('refuses a NUL with the value_error wording and accepts other text', () => {
    expect(textField.safeParse('Zahle jewelry').success).toBe(true);
    expect(issueOf(textField, 'a\0b')).toEqual({ message: 'Value error, text must not contain NUL characters', pydantic: { type: 'value_error' } });
  });
});

describe('maxChars', () => {
  it("counts code points: 500 '😀' pass, 501 'x' → string_too_long {max_length: 500}", () => {
    expect(maxChars(500).safeParse('😀'.repeat(500)).success).toBe(true);
    expect(issueOf(maxChars(500), 'x'.repeat(501))).toEqual({
      message: 'String should have at most 500 characters',
      pydantic: { type: 'string_too_long', ctx: { max_length: 500 } },
    });
  });
});

describe('intField', () => {
  const f = intField({ ge: 0, le: INT4_MAX });
  it.each([0, 5, 2147483647, 4.0])('accepts %j', (v) => {
    expect(f.parse(v)).toBe(v);
  });
  it.each([
    [-1, 'greater_than_equal', { ge: 0 }],
    [2147483648, 'less_than_equal', { le: INT4_MAX }],
    [1.5, 'int_from_float', undefined],
    ['4', 'int_type', undefined],
    [true, 'int_type', undefined],
    [{}, 'int_type', undefined],
    [null, 'int_type', undefined],
  ])('refuses %j as %s', (input, type, ctx) => {
    expect(issueOf(f, input).pydantic).toEqual(ctx ? { type, ctx } : { type });
  });
  it('undefined is missing', () => {
    expect(issueOf(f, undefined).message).toBe('Field required');
  });
  it('bounds are optional', () => {
    expect(intField({}).parse(-7)).toBe(-7);
    expect(Object.is(intField({ ge: 0 }).parse(-0), 0)).toBe(true); // -0 is 0, never a change
  });
});

describe('intField gt', () => {
  it('intField({gt: 0}): 0 and -0 → greater_than; 1 → 1', () => {
    const f = intField({ gt: 0 });
    for (const v of [0, -0]) {
      expect(issueOf(f, v)).toEqual({ message: 'Input should be greater than 0', pydantic: { type: 'greater_than', ctx: { gt: 0 } } });
    }
    expect(f.parse(1)).toBe(1);
  });
});

describe('instantField', () => {
  it('accepts Z, ±HH:MM and zone-less (UTC); refuses 2026-02-30', () => {
    expect(instantField.parse('2026-03-01T10:00:00Z')).toBe('2026-03-01T10:00:00Z');
    expect(instantField.parse('2026-03-01T10:00:00+03:00')).toBe('2026-03-01T10:00:00+03:00');
    expect(instantField.parse('2026-03-01 10:00')).toBe('2026-03-01T10:00Z');
    expect(instantField.parse('2026-03-01')).toBe('2026-03-01T00:00:00Z');
    expect(issueOf(instantField, '2026-02-30').pydantic).toEqual({
      type: 'datetime_from_date_parsing',
      ctx: { error: 'invalid datetime' },
    });
  });
  it('parseInstant is null for text that is no date', () => {
    expect(parseInstant('yesterday')).toBeNull();
  });
  it('parseInstant bounds the instant to what Postgres prints as a 4-digit AD year in any zone', () => {
    for (const v of ['0000-01-01', '0001-01-01T00:00:00+01:00', '9999-12-31T23:59:59-01:00']) expect(parseInstant(v), v).toBeNull();
    expect(parseInstant('9999-12-31')).toBeNull(); // the bound itself is refused
    expect(parseInstant('0001-01-02')).toBe('0001-01-02T00:00:00Z');
    expect(parseInstant('9999-12-30T23:59:59Z')).toBe('9999-12-30T23:59:59Z');
  });
});

describe('minChars wording', () => {
  it('says "1 character" for 1 and "8 characters" for 8', () => {
    expect(issueOf(minChars(1), '').message).toBe('String should have at least 1 character');
    expect(issueOf(minChars(8), 'abc').message).toBe('String should have at least 8 characters');
  });
});

describe('httpUrlField', () => {
  it.each(['http://x.test/a.jpg', 'https://x.test/a b?q=1#h', 'HTTPS://X.TEST/A'])('accepts %j as sent', (u) => {
    expect(httpUrlField.parse(u)).toBe(u);
  });

  it.each([
    ['javascript:alert(1)', 'url_scheme', "URL scheme should be 'http' or 'https'"],
    ['ftp://x.test/a', 'url_scheme', "URL scheme should be 'http' or 'https'"],
    ['data:text/html,x', 'url_scheme', "URL scheme should be 'http' or 'https'"],
    ['not a url', 'url_parsing', 'Input should be a valid URL, invalid format'],
    ['http://', 'url_parsing', 'Input should be a valid URL, invalid format'],
    ['https://x.test/a\u0000b', 'value_error', 'Value error, URL must not contain control characters or surrounding spaces'],
    ['\u0000https://x.test/', 'value_error', 'Value error, URL must not contain control characters or surrounding spaces'],
    [' https://x.test/', 'value_error', 'Value error, URL must not contain control characters or surrounding spaces'],
    ['https://x.test/ ', 'value_error', 'Value error, URL must not contain control characters or surrounding spaces'],
    ['https://x.test/a\tb', 'value_error', 'Value error, URL must not contain control characters or surrounding spaces'],
    ['https://x.test/a\u007fb', 'value_error', 'Value error, URL must not contain control characters or surrounding spaces'],
  ])('refuses %j as %s', (input, type, message) => {
    expect(issueOf(httpUrlField, input)).toEqual({ message, pydantic: { type, ...(type === 'url_scheme' ? { ctx: { expected_schemes: "'http' or 'https'" } } : type === 'url_parsing' ? { ctx: { error: 'invalid format' } } : {}) } });
  });

  it('2048 characters pass, 2049 → string_too_long', () => {
    const url = (n: number) => `https://x.test/${'a'.repeat(n - 'https://x.test/'.length)}`;
    expect(httpUrlField.safeParse(url(2048)).success).toBe(true);
    expect(issueOf(httpUrlField, url(2049)).pydantic).toEqual({ type: 'string_too_long', ctx: { max_length: 2048 } });
  });

  it('a non-string is refused', () => {
    expect(httpUrlField.safeParse(5).success).toBe(false);
  });
});

describe('dateField', () => {
  it.each(['2026-11-15', '2024-02-29', '0004-02-29', '0001-01-01', '9999-12-31'])('accepts %s', (v) => {
    expect(dateField.parse(v)).toBe(v);
  });
  const date = (error: string) => ({ type: 'date_from_datetime_parsing', ctx: { error } });
  it.each([
    ['abc', date('input is too short')],
    ['2026-11-1', date('input is too short')],
    ['2026-13-01', date('month value is outside expected range of 1-12')],
    ['2026-00-10', date('month value is outside expected range of 1-12')],
    ['2026-02-29', date('day value is outside expected range')],
    ['2026-04-31', date('day value is outside expected range')],
    ['2026-04-00', date('day value is outside expected range')],
    ['0100-02-29', date('day value is outside expected range')],
    ['2026/11/15', date('invalid date format')],
    // Pydantic accepts a midnight datetime for a date field; Node refuses it (a planned difference, R5)
    ['2026-11-15T00:00:00', date('invalid date format')],
    ['2026-11-15\n', date('invalid date format')],
    ['ééééé', date('invalid date format')], // 5 characters, 10 UTF-8 bytes: Pydantic counts bytes, so not too short
    ['1699920000', date('invalid date format')], // numeric strings are timestamps in Pydantic (R5)
    ['0000-13-01', date('month value is outside expected range of 1-12')],
    ['0000-00-00', date('month value is outside expected range of 1-12')],
    ['0000-02-30', date('day value is outside expected range')],
  ])('refuses %j', (input, pydantic) => {
    const got = issueOf(dateField, input);
    expect(got.pydantic).toEqual(pydantic);
    expect(got.message).toBe(`Input should be a valid date or datetime, ${pydantic.ctx.error}`);
  });
  it('year 0 is date_parsing, not a Postgres 500 (R4)', () => {
    expect(issueOf(dateField, '0000-01-01')).toEqual({
      message: 'Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range',
      pydantic: { type: 'date_parsing', ctx: { error: 'year 0 is out of range' } },
    });
  });
  it('year 0 with a real calendar day is the year-0 body, leap day included', () => {
    for (const v of ['0000-01-01', '0000-02-29']) expect(issueOf(dateField, v).pydantic).toEqual({ type: 'date_parsing', ctx: { error: 'year 0 is out of range' } });
  });
  it.each([5, 1_700_000_000, 86400.5, true, null, {}])('a non-string %j is date_type (integer timestamps refused, R5)', (v) => {
    expect(issueOf(dateField, v)).toEqual({ message: 'Input should be a valid date', pydantic: { type: 'date_type' } });
  });
  it('undefined is missing', () => {
    expect(issueOf(dateField, undefined)).toEqual({ message: 'Field required', pydantic: { type: 'missing' } });
  });
});

describe('decimalString minusZero refuse', () => {
  const rule = { precision: 18, scale: 2, ge: 0, minusZero: 'refuse' as const };
  it.each(['-0', '-0.00', '-.0', -0, '-0.004', -0.004])('refuses %j', (v) => {
    expect(issueOf(decimalString(rule), v)).toEqual({
      message: 'Input should be greater than or equal to 0',
      pydantic: { type: 'greater_than_equal', ctx: { ge: 0 } },
    });
  });
  it('still takes a plain zero, and refuses -0.01 on the bound', () => {
    expect(decimalString(rule).parse('0')).toBe('0.00');
    expect(decimalString(rule).parse(0)).toBe('0.00');
    expect(issueOf(decimalString(rule), '-0.01').pydantic).toEqual({ type: 'greater_than_equal', ctx: { ge: 0 } });
  });
  it('without the flag "-0" is still "0.00"', () => {
    expect(decimalString({ precision: 18, scale: 2, ge: 0 }).parse('-0')).toBe('0.00');
    expect(decimalString({ precision: 18, scale: 2 }).parse(-0)).toBe('0.00');
  });
});

describe('parseChoice', () => {
  const LOTS = ['LOT', 'COIN'] as const;
  it("an exact value passes; 'lot' and 'LOT ' → HttpError 422 with the given detail", () => {
    expect(parseChoice(LOTS, 'LOT', 'bad')).toBe('LOT');
    for (const raw of ['lot', 'LOT ', '']) {
      let caught: unknown;
      try {
        parseChoice(LOTS, raw, `Invalid kind '${raw}'`);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect(caught).toMatchObject({ status: 422, detail: `Invalid kind '${raw}'` });
    }
  });
});

const decimalText = decimalTextWith();

describe('decimalText', () => {
  it.each([
    [25, { value: '25', text: '25' }],
    [25.5, { value: '25.5', text: '25.5' }],
    ['25.50', { value: '25.5', text: '25.50' }],
    [1e2, { value: '100', text: '100' }],
  ])('accepts %j and keeps the text as sent', (input, out) => {
    expect(decimalText.parse(input)).toEqual(out);
  });

  it.each([
    [null, 'decimal_type'],
    ['abc', 'decimal_parsing'],
    ['NaN', 'decimal_parsing'],
    [{}, 'decimal_type'],
    [JSON.parse('1e400') as number, 'decimal_parsing'], // past the double range: Infinity (Python's finite_number)
  ])('refuses %j as %s', (input, type) => {
    expect(issueOf(decimalText, input).pydantic).toMatchObject({ type });
  });
});
