import { z } from 'zod';
import { instantField } from '../core/fields.js';
import { MISSING, pydanticParams } from '../core/http-errors.js';

type Complaint = { type: string; message: string; ctx?: Record<string, unknown> };

/** Pydantic's complaint about a query integer, or null when it is fine. */
function intComplaint(raw: string, ge: number, le: number): Complaint | null {
  if (!/^[+-]?\d+$/.test(raw)) return { type: 'int_parsing', message: 'Input should be a valid integer, unable to parse string as an integer' };
  const n = Number(raw);
  if (n < ge) return { type: 'greater_than_equal', message: `Input should be greater than or equal to ${ge}`, ctx: { ge } };
  if (n > le) return { type: 'less_than_equal', message: `Input should be less than or equal to ${le}`, ctx: { le } };
  return null;
}

/** The int in `raw`, or a custom issue carrying Pydantic's complaint. */
function readQueryInt(raw: string, ge: number, le: number, ctx: z.RefinementCtx): number {
  const c = intComplaint(raw, ge, le);
  if (!c) return Number(raw);
  ctx.addIssue({ code: 'custom', message: c.message, params: pydanticParams(c.type, c.ctx) });
  return z.NEVER;
}

/** FastAPI's Query(fallback, ge=…, le=…) for an int. */
export function queryInt(fallback: number, ge: number, le = Number.POSITIVE_INFINITY) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => (raw === undefined ? fallback : readQueryInt(raw, ge, le, ctx)));
}

/** FastAPI's Query(..., ge=…, le=…) for an int: absent is "Field required". */
export function requiredQueryInt(ge: number, le = Number.POSITIVE_INFINITY) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw !== undefined) return readQueryInt(raw, ge, le, ctx);
      ctx.addIssue({ code: 'custom', message: MISSING.msg, params: pydanticParams(MISSING.type) });
      return z.NEVER;
    });
}

export const queryDatetime = instantField.optional();

const TRUE_WORDS = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE_WORDS = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

/** FastAPI's Query(fallback) for a bool: Pydantic's lax words, any case, no trimming. */
export function queryBool<D extends boolean | undefined>(fallback: D): z.ZodType<boolean | D, string | undefined> {
  return z
    .string()
    .optional()
    .transform((raw, ctx): boolean | D => {
      if (raw === undefined) return fallback;
      const w = raw.toLowerCase();
      if (TRUE_WORDS.has(w)) return true;
      if (FALSE_WORDS.has(w)) return false;
      ctx.addIssue({
        code: 'custom',
        message: 'Input should be a valid boolean, unable to interpret input',
        params: pydanticParams('bool_parsing'),
      });
      return z.NEVER;
    });
}

/** OFFSET for a page; a page far past the end is empty, not an OFFSET overflow. */
export const pageOffset = (page: number, size: number): number => Math.min((page - 1) * size, Number.MAX_SAFE_INTEGER);

/** Makes `%`, `_` and `\` literal in an ILIKE pattern (Postgres's default escape is a backslash). */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&');
