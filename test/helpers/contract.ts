import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';

export type ContractRequest = {
  name: string;
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
};
export type RecordedStep = {
  name: string;
  request: ContractRequest;
  response: { status: number; contentType: string; body: unknown };
};
export type Recording = { phase: string; recordedAt: string; steps: RecordedStep[] };

const VOLATILE = /^id$|_id$|_at$|hash$|^access_token$/;

// null stays null (absent is not the same as present); a timestamp keeps its shape, only the digits go
function maskValue(k: string, x: unknown): unknown {
  if (x === null) return null;
  if (k.endsWith('_at') && typeof x === 'string') return x.replace(/\d/g, '0');
  return '<masked>';
}

export function maskVolatile(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(maskVolatile);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, VOLATILE.test(k) ? maskValue(k, x) : maskVolatile(x)]),
    );
  }
  return v;
}

/** Splits a response into media type (no charset) and body: parsed JSON, else text. */
export function readBody(contentTypeHeader: string, text: string): { contentType: string; body: unknown } {
  const contentType = (contentTypeHeader.split(';')[0] ?? '').trim();
  return { contentType, body: contentType === 'application/json' && text ? JSON.parse(text) : text };
}

export async function replayRecording(
  app: FastifyInstance,
  rec: Recording,
): Promise<{ name: string; ok: boolean; diff?: string }[]> {
  const results: { name: string; ok: boolean; diff?: string }[] = [];
  for (const { name, request, response } of rec.steps) {
    const res = await app.inject({
      method: request.method,
      url: request.path,
      ...(request.body !== undefined ? { payload: JSON.stringify(request.body), headers: { 'content-type': 'application/json' } } : {}),
    });
    const got = readBody(String(res.headers['content-type'] ?? ''), res.body);
    const actual = { status: res.statusCode, contentType: got.contentType, body: maskVolatile(got.body) };
    const expected = { ...response, body: maskVolatile(response.body) };
    const same = isDeepStrictEqual(actual, expected);
    results.push(same ? { name, ok: true } : { name, ok: false, diff: `expected ${JSON.stringify(expected)}\nactual   ${JSON.stringify(actual)}` });
  }
  return results;
}
