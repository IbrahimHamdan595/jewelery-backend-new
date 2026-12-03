import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { decimalString, emailField, maxChars, minChars, passwordField, textField } from '../../../src/core/fields.js';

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
