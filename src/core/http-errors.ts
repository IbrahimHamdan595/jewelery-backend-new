import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';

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

const LOC_PREFIX: Record<string, string> = { body: 'body', querystring: 'query', params: 'path' };
const REQUEST_PART: Record<string, 'body' | 'query' | 'params'> = { body: 'body', querystring: 'query', params: 'params' };
const JSON_PARSE_CODES = new Set(['FST_ERR_CTP_INVALID_JSON_BODY', 'FST_ERR_CTP_EMPTY_JSON_BODY']);

/** Walks `path` into `root`; undefined/null when absent. Numeric segments index arrays. */
function inputAt(root: unknown, path: (string | number)[]): unknown {
  let cur = root;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur ?? null;
}

function toDetails(err: FastifyError & { validation: NonNullable<FastifyError['validation']> }, req: FastifyRequest): ValidationDetail[] {
  const ctx = err.validationContext ?? 'body';
  const root = req[REQUEST_PART[ctx] ?? 'body'];
  return err.validation.map((v) => {
    const path: (string | number)[] = [];
    for (const seg of v.instancePath.split('/').slice(1)) {
      path.push(/^\d+$/.test(seg) && Array.isArray(inputAt(root, path)) ? Number(seg) : seg);
    }
    return { type: v.keyword, loc: [LOC_PREFIX[ctx] ?? ctx, ...path], msg: v.message ?? '', input: inputAt(root, path) };
  });
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ detail: err.detail });
    const fe = err as FastifyError;
    if (hasZodFastifySchemaValidationErrors(fe)) {
      return reply.code(422).send({ detail: toDetails(fe as never, req) });
    }
    if (fe.code && JSON_PARSE_CODES.has(fe.code)) {
      const detail: ValidationDetail[] = [{ type: 'json_invalid', loc: ['body'], msg: fe.message, input: null }];
      return reply.code(422).send({ detail });
    }
    req.log.error({ err, reqId: req.id }, 'unhandled error');
    return reply.code(500).type('text/plain').send('Internal Server Error');
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ detail: 'Not Found' }));
}
