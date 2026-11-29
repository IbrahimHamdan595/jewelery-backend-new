import type { FastifyError, FastifyInstance, FastifyRequest, FastifySchemaCompiler } from 'fastify';
import type { z } from 'zod';

export type ValidationDetail = { type: string; loc: (string | number)[]; msg: string; input: unknown };

/** Handled error: the body is `{detail}` with this status, like FastAPI's HTTPException. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string | Record<string, unknown>,
  ) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
}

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
 * ambiguous for keys containing "/"), so the exact path travels in `params.zodPath`.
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
      params: { zodPath: i.path },
    })) as never,
  };
};

/** Walks `path` into `root`; undefined/null when absent. Numeric segments index arrays. */
function inputAt(root: unknown, path: (string | number)[]): unknown {
  let cur = root;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur ?? null;
}

const SECRET_KEY = /pass|token|secret|authorization|cookie/i;

/** Headers and cookies never echo; neither do body/query fields whose last key looks secret. */
function echoedInput(ctx: string, root: unknown, path: (string | number)[]): unknown {
  if (ctx === 'headers' || ctx === 'cookies') return null;
  if (SECRET_KEY.test(String(path.at(-1) ?? ''))) return null;
  return inputAt(root, path);
}

function toDetails(err: FastifyError & { validation: NonNullable<FastifyError['validation']> }, req: FastifyRequest): ValidationDetail[] {
  const ctx = err.validationContext ?? 'body';
  const root = req[REQUEST_PART[ctx] ?? 'body'];
  return err.validation.map((v) => {
    const path = (v.params as { zodPath: (string | number)[] }).zodPath.map((k) => (typeof k === 'symbol' ? String(k) : k));
    return { type: v.keyword, loc: [LOC_PREFIX[ctx] ?? ctx, ...path], msg: v.message ?? '', input: echoedInput(ctx, root, path) };
  });
}

const isZodValidation = (e: FastifyError): boolean =>
  Array.isArray(e.validation) && 'zodPath' in (e.validation[0]?.params ?? {});
// only Fastify's own errors (FST_ codes) may show their message; anything else is an internal error
const isClientError = (e: FastifyError): boolean => {
  const status = Number(e.statusCode); // NaN when absent, and NaN compares false
  return String(e.code).startsWith('FST_') && status >= 400 && status < 500;
};

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ detail: err.detail });
    const fe = err as FastifyError;
    if (isZodValidation(fe)) {
      return reply.code(422).send({ detail: toDetails(fe as never, req) });
    }
    if (fe.code && JSON_PARSE_CODES.has(fe.code)) {
      const detail: ValidationDetail[] = [{ type: 'json_invalid', loc: ['body'], msg: fe.message, input: null }];
      return reply.code(422).send({ detail });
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
