import { z } from 'zod';
import { MISSING, pydanticParams, type Wording } from './http-errors.js';
import { Dec, toScale } from './money.js';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Pydantic's min_length counts characters (code points); Zod's .min() counts UTF-16 units, where an emoji is two
export const minChars = (n: number) =>
  z.string().refine((s) => [...s].length >= n, {
    message: `String should have at least ${plural(n, 'character')}`,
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

// null alone means "unchanged" for a NOT NULL column (A5); `clear` accepts null as "set to null"
export const dropNull = (v: unknown): unknown => (v === null ? undefined : v);
export const keep = <T extends z.ZodType>(s: T) => z.preprocess(dropNull, s.optional());
export const clear = <T extends z.ZodType>(s: T) => s.nullable().optional();

const hasControl = (s: string): boolean => [...s].some((c) => c < ' ' || c === '\u007f');

/** The URL's parse error and scheme check, as Pydantic's AnyHttpUrl words them. */
function checkHttpUrl(s: string, ctx: z.RefinementCtx): void {
  const fail = (message: string, type: string, extra?: Record<string, unknown>) =>
    ctx.addIssue({ code: 'custom', message, params: pydanticParams(type, extra) });
  // new URL() strips leading control characters and spaces and drops tabs and newlines, so the stored text
  // would differ from the checked text; a NUL in a varchar is a 500. Refuse them before parsing.
  if (hasControl(s) || s !== s.trim()) return fail('Value error, URL must not contain control characters or surrounding spaces', 'value_error');
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return fail('Input should be a valid URL, invalid format', 'url_parsing', { error: 'invalid format' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail("URL scheme should be 'http' or 'https'", 'url_scheme', { expected_schemes: "'http' or 'https'" });
  }
}

/** An http(s) URL of at most 2048 characters, stored exactly as sent. */
export const httpUrlField = maxChars(2048).pipe(z.string().superRefine(checkHttpUrl));

// Text that lands in a btree index (names, slugs, category keys): Postgres refuses an entry over 2704 bytes (54000, a 500).
// 255 code points at 4 bytes each stay under it.
export const shortTextField = textField.pipe(maxChars(255));

export type DecimalRule = { precision: number; scale: number; gt?: number; ge?: number; le?: number };

export const DECIMAL_TEXT = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NOT_DECIMAL: Wording = { type: 'decimal_parsing', msg: 'Input should be a valid decimal' };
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

export const INT4_MAX = 2_147_483_647;

/** A strict JSON integer (a string such as "4" is refused, like the strict booleans) within optional bounds. */
export const intField = ({ ge, le }: { ge?: number; le?: number }): z.ZodType<number> =>
  z.unknown().transform((input, ctx) => {
    let fail: Wording | null = null;
    if (typeof input !== 'number') fail = input === undefined ? MISSING : { type: 'int_type', msg: 'Input should be a valid integer' };
    else if (!Number.isInteger(input)) {
      fail = { type: 'int_from_float', msg: 'Input should be a valid integer, got a number with a fractional part' };
    } else if (ge !== undefined && input < ge) {
      fail = { type: 'greater_than_equal', msg: `Input should be greater than or equal to ${ge}`, ctx: { ge } };
    } else if (le !== undefined && input > le) {
      fail = { type: 'less_than_equal', msg: `Input should be less than or equal to ${le}`, ctx: { le } };
    }
    if (!fail) return input === 0 ? 0 : (input as number); // -0 is 0, or a PATCH of 0 looks like a change
    ctx.issues.push({ code: 'custom', input, message: fail.msg, params: pydanticParams(fail.type, fail.ctx) });
    return z.NEVER;
  });

const DATETIME = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:\d{2})?)?$/i;

const FIRST = Date.parse('0001-01-02T00:00:00Z'); // Postgres must print it back as a 4-digit AD year in any session zone, or pydanticJson throws after the write
const LAST = Date.parse('9999-12-31T00:00:00Z');

/** An ISO date or date-time as text Postgres reads as one instant (no zone means UTC), or null. */
export function parseInstant(raw: string): string | null {
  const m = DATETIME.exec(raw);
  if (!m) return null;
  const date = m[1] ?? '';
  const iso = `${date}T${m[2] ?? '00:00:00'}${(m[3] ?? 'Z').toUpperCase()}`;
  // Date.parse rolls 2026-02-30 over into March, so the calendar date must come back as given
  const ms = Date.parse(iso);
  const real = ms >= FIRST && ms < LAST && new Date(`${date}T00:00:00Z`).toISOString().startsWith(date);
  return real ? iso : null;
}

/** An ISO date or date-time, for bodies and query strings alike. */
export const instantField: z.ZodType<string> = z.string().transform((raw, ctx) => {
  const instant = parseInstant(raw);
  if (instant) return instant;
  ctx.addIssue({
    code: 'custom',
    message: 'Input should be a valid datetime or date, invalid datetime',
    params: pydanticParams('datetime_from_date_parsing', { error: 'invalid datetime' }),
  });
  return z.NEVER;
});
