import { z } from 'zod';
import { MISSING, pydanticParams, type Wording } from './http-errors.js';
import { Dec, toScale } from './money.js';

// Pydantic's min_length counts characters (code points); Zod's .min() counts UTF-16 units, where an emoji is two
export const minChars = (n: number) =>
  z.string().refine((s) => [...s].length >= n, {
    message: `String should have at least ${n} characters`,
    params: pydanticParams('string_too_short', { min_length: n }),
  });

export const maxChars = (n: number) =>
  z.string().refine((s) => [...s].length <= n, {
    message: `String should have at most ${n} characters`,
    params: pydanticParams('string_too_long', { max_length: n }),
  });

// A1: trimmed and lower-cased before the lookup. Pydantic's EmailStr also refuses special-use domains (.test,
// .local); that is not copied, so local accounts such as owner@example.test can sign in.
// At most 254 characters (the RFC limit), refused as email-validator refuses a long address.
export const emailField = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .refine((s) => s.length <= 254, {
    message: 'value is not a valid email address: The email address is too long.',
    params: pydanticParams('value_error', { reason: 'The email address is too long.' }),
  })
  .pipe(z.email());

// bcrypt cannot hash a NUL byte (hashPassword throws RangeError, which would be a 500)
export const passwordField = minChars(8).refine((s) => !s.includes('\0'), {
  message: 'Value error, password must not contain NUL characters',
  params: pydanticParams('value_error'),
});

// Postgres refuses a NUL in text (SQLSTATE 22021, a 500), so free text and ids are refused here as a 422
export const textField = z.string().refine((s) => !s.includes('\0'), {
  message: 'Value error, text must not contain NUL characters',
  params: pydanticParams('value_error'),
});

export type DecimalRule = { precision: number; scale: number; gt?: number; ge?: number; le?: number };

export const DECIMAL_TEXT = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NOT_DECIMAL: Wording = { type: 'decimal_parsing', msg: 'Input should be a valid decimal' };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The input as a decimal (a zero without its sign), or the type-level failure. */
function readDecimal(input: unknown): Dec | Wording {
  let d: Dec;
  if (input === undefined) return MISSING;
  if (typeof input === 'string') {
    if (!DECIMAL_TEXT.test(input)) return NOT_DECIMAL;
    d = new Dec(input);
  } else if (typeof input === 'number') {
    // shortcut: JSON.parse has already read the number; at ≤15 significant digits that read is exact. Upgrade only if a client needs more.
    if (!Number.isFinite(input) || new Dec(input).sd() > 15) return NOT_DECIMAL;
    d = new Dec(input);
  } else {
    return { type: 'decimal_type', msg: 'Decimal input should be an integer, float, string or Decimal object' };
  }
  return d.isZero() ? new Dec(0) : d;
}

/** Bounds come before digit counts, so "1000" for a VAT percent reads "less than or equal to 100". */
function boundIssue(d: Dec, { gt, ge, le }: DecimalRule): Wording | null {
  if (gt !== undefined && !d.gt(gt)) return { type: 'greater_than', msg: `Input should be greater than ${gt}`, ctx: { gt } };
  if (ge !== undefined && d.lt(ge)) {
    return { type: 'greater_than_equal', msg: `Input should be greater than or equal to ${ge}`, ctx: { ge } };
  }
  if (le !== undefined && d.gt(le)) return { type: 'less_than_equal', msg: `Input should be less than or equal to ${le}`, ctx: { le } };
  return null;
}

function digitIssue(d: Dec, { precision, scale }: DecimalRule): Wording | null {
  if (d.decimalPlaces() > scale) {
    return {
      type: 'decimal_max_places',
      msg: `Decimal input should have no more than ${plural(scale, 'decimal place')}`,
      ctx: { decimal_places: scale },
    };
  }
  const whole = d.abs().lt(1) ? 0 : d.abs().trunc().toFixed(0).length;
  const maxWhole = precision - scale;
  if (whole > maxWhole) {
    return {
      type: 'decimal_whole_digits',
      msg: `Decimal input should have no more than ${plural(maxWhole, 'digit')} before the decimal point`,
      ctx: { whole_digits: maxWhole },
    };
  }
  return null;
}

/** A strict decimal for a NUMERIC(precision, scale) column: the output is always a string at that scale. */
export const decimalString = (rule: DecimalRule): z.ZodType<string> =>
  z.unknown().transform((input, ctx) => {
    const read = readDecimal(input);
    const fail = read instanceof Dec ? (boundIssue(read, rule) ?? digitIssue(read, rule)) : read;
    if (fail) {
      ctx.issues.push({ code: 'custom', input, message: fail.msg, params: pydanticParams(fail.type, fail.ctx) });
      return z.NEVER;
    }
    return toScale(read as Dec, rule.scale);
  });
