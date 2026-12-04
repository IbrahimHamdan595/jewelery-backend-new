import type { FastifyError, FastifyInstance, FastifyRequest, FastifySchemaCompiler } from 'fastify';
import type { z } from 'zod';
import { PasswordTooLongError } from './password.js';

export type ValidationDetail = {
  type: string;
  loc: (string | number)[];
  msg: string;
  input: unknown;
  ctx?: Record<string, unknown>;
};

/** Handled error: the body is `{detail}` with this status, like FastAPI's HTTPException. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string | Record<string, unknown> | ValidationDetail[],
  ) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
}

/** slowapi's 429, whose body is `{"error": "Rate limit exceeded: 5 per 1 minute"}`, not FastAPI's `{detail}`. */
export class RateLimitedError extends Error {
  constructor(limit: string) {
    super(`Rate limit exceeded: ${limit}`);
    this.name = 'RateLimitedError';
  }
}

/** Pydantic's error type and ctx, carried in a custom Zod issue's `params` so the 422 reads like FastAPI's. */
export type PydanticIssue = { type: string; ctx?: Record<string, unknown> };
export const pydanticParams = (type: string, ctx?: Record<string, unknown>): { pydantic: PydanticIssue } => ({
  pydantic: ctx ? { type, ctx } : { type },
});

const LOC_PREFIX: Record<string, string> = { body: 'body', querystring: 'query', params: 'path', headers: 'header' };
const REQUEST_PART: Record<string, 'body' | 'query' | 'params' | 'headers'> = {
  body: 'body',
  querystring: 'query',
  params: 'params',
  headers: 'headers',
};
const JSON_PARSE_CODES = new Set(['FST_ERR_CTP_INVALID_JSON_BODY', 'FST_ERR_CTP_EMPTY_JSON_BODY']);

/**
 * Own Zod validator: fastify-type-provider-zod drops the issue `path` (only a "/"-joined instancePath survives,
 * ambiguous for keys containing "/"), so the exact path travels in `params.zodPath`, and the issue in `params.issue`.
 */
export const validatorCompiler: FastifySchemaCompiler<z.ZodType> = ({ schema }) => (data) => {
  const r = schema.safeParse(data);
  if (r.success) return { value: r.data };
  return {
    error: r.error.issues.map((i) => ({
      keyword: i.code,
      instancePath: '',
      schemaPath: '',
      message: i.message,
      params: { zodPath: i.path, issue: i },
    })) as never,
  };
};

/** Walks `path` into `root`; undefined as soon as something on the way is missing. Numeric segments index arrays. */
function rawAt(root: unknown, path: (string | number)[]): unknown {
  let cur = root;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (!Object.hasOwn(cur, key)) return undefined;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur;
}

/** Keys whose values are never echoed in a 422 and never recorded. */
export const SECRET_KEY = /pass|token|secret|authorization|cookie/i;

/** Never echoed: headers and cookies, anything under a secret-looking key at any depth, and whole objects or arrays (they may hold one). */
export function echoedInput(ctx: string, raw: unknown, path: (string | number)[]): unknown {
  if (ctx === 'headers' || ctx === 'cookies') return null;
  if (path.some((k) => SECRET_KEY.test(String(k)))) return null;
  return raw !== null && typeof raw === 'object' ? null : (raw ?? null);
}

/** The parts of a Zod issue the translation reads. */
export type IssueInfo = {
  code?: string;
  expected?: string;
  format?: string;
  values?: readonly unknown[];
  params?: { pydantic?: PydanticIssue };
};
export type Wording = { type: string; msg: string; ctx?: Record<string, unknown> };

export const MISSING: Wording = { type: 'missing', msg: 'Field required' };
const BY_EXPECTED = new Map<string | undefined, Wording>([
  ['boolean', { type: 'bool_type', msg: 'Input should be a valid boolean' }],
  ['array', { type: 'list_type', msg: 'Input should be a valid list' }],
  ['string', { type: 'string_type', msg: 'Input should be a valid string' }],
  // only a whole body gets here in Phase 2 (FastAPI's words for it); a nested model would be Pydantic's model_type
  ['object', { type: 'model_attributes_type', msg: 'Input should be a valid dictionary or object to extract fields from' }],
]);

/** email-validator's words for the usual mistakes; Zod only says the address is invalid. */
export function emailReason(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const at = s.indexOf('@');
  if (at < 0) return 'An email address must have an @-sign.';
  if (at === 0) return 'There must be something before the @-sign.';
  if (at === s.length - 1) return 'There must be something after the @-sign.';
  if (!s.slice(at + 1).includes('.')) return 'The part after the @-sign is not valid. It should have a period.';
  return 'The email address is not valid.';
}

const typeWording = (issue: IssueInfo, fallback: Wording, raw: unknown): Wording =>
  raw === undefined ? MISSING : (BY_EXPECTED.get(issue.expected) ?? fallback);

/** Pydantic's enum error: the allowed values read 'A' or 'B', or 'A', 'B' or 'C'. */
function enumWording(values: readonly unknown[]): Wording {
  const q = values.map((v) => `'${String(v)}'`);
  const expected = q.length < 2 ? q.join('') : `${q.slice(0, -1).join(', ')} or ${q[q.length - 1]}`;
  return { type: 'enum', msg: `Input should be ${expected}`, ctx: { expected } };
}

/** Pydantic's type, msg and ctx for a Zod issue; Zod's own code and message where there is no mapping yet. */
export function toPydantic(issue: IssueInfo | undefined, fallback: Wording, raw: unknown): Wording {
  if (!issue) return fallback;
  if (issue.code === 'invalid_type') return typeWording(issue, fallback, raw);
  if (issue.code === 'invalid_value' && issue.values) return raw === undefined ? MISSING : enumWording(issue.values);
  if (issue.code === 'invalid_format' && issue.format === 'email') {
    const reason = emailReason(raw);
    return { type: 'value_error', msg: `value is not a valid email address: ${reason}`, ctx: { reason } };
  }
  const p = issue.params?.pydantic;
  return p ? { ...p, msg: fallback.msg } : fallback;
}

type Validation = { keyword: string; message?: string; params: Record<string, unknown> };

function toDetail(ctx: string, root: unknown, v: Validation): ValidationDetail {
  const { zodPath, issue } = v.params as { zodPath: PropertyKey[]; issue?: IssueInfo };
  const path = zodPath.map((k) => (typeof k === 'symbol' ? String(k) : k));
  const raw = rawAt(root, path);
  const w = toPydantic(issue, { type: v.keyword, msg: v.message ?? '' }, raw);
  const detail: ValidationDetail = { type: w.type, loc: [LOC_PREFIX[ctx] ?? ctx, ...path], msg: w.msg, input: echoedInput(ctx, raw, path) };
  return w.ctx ? { ...detail, ctx: w.ctx } : detail;
}

function toDetails(err: FastifyError & { validation: Validation[] }, req: FastifyRequest): ValidationDetail[] {
  const ctx = err.validationContext ?? 'body';
  const root = req[REQUEST_PART[ctx] ?? 'body'];
  return err.validation.map((v) => toDetail(ctx, root, v));
}

const isZodValidation = (e: FastifyError): boolean =>
  Array.isArray(e.validation) && 'zodPath' in (e.validation[0]?.params ?? {});
// only Fastify's own errors (FST_ codes) may show their message; anything else is an internal error
const isClientError = (e: FastifyError): boolean => {
  const status = Number(e.statusCode); // NaN when absent, and NaN compares false
  return String(e.code).startsWith('FST_') && status >= 400 && status < 500;
};
// a request body that broke off (client gone, bad chunking): Fastify marks it 400 but gives it no FST_ code
const isBodyStreamError = (e: unknown, req: FastifyRequest): boolean => req.raw.errored === e;

/** Errors raised on purpose, each answered in its FastAPI or slowapi shape. */
function ownAnswer(err: unknown): { status: number; body: unknown } | null {
  if (err instanceof HttpError) return { status: err.status, body: { detail: err.detail } };
  if (err instanceof RateLimitedError) return { status: 429, body: { error: err.message } };
  // FastAPI turns a new password over bcrypt's 72 bytes into this 422 (app/main.py)
  if (err instanceof PasswordTooLongError) return { status: 422, body: { detail: err.message } };
  return null;
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: unknown, req, reply) => {
    const own = ownAnswer(err);
    if (own) return reply.code(own.status).send(own.body);
    const fe = err as FastifyError;
    if (isZodValidation(fe)) return reply.code(422).send({ detail: toDetails(fe as never, req) });
    if (fe.code && JSON_PARSE_CODES.has(fe.code)) {
      const detail: ValidationDetail[] = [{ type: 'json_invalid', loc: ['body'], msg: fe.message, input: null }];
      return reply.code(422).send({ detail });
    }
    if (isBodyStreamError(err, req)) {
      req.log.warn({ err, reqId: req.id }, 'client error');
      return reply.code(400).send({ detail: 'Bad Request' });
    }
    if (isClientError(fe)) {
      req.log.warn({ err, reqId: req.id }, 'client error');
      return reply.code(fe.statusCode as number).send({ detail: fe.message });
    }
    req.log.error({ err, reqId: req.id }, 'unhandled error');
    return reply.code(500).type('text/plain').send('Internal Server Error');
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ detail: 'Not Found' }));
}
