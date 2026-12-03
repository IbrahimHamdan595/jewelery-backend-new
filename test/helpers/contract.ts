import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import {
  maskCookie,
  parseSetCookie,
  readBody,
  requestHeaders,
  updateJar,
  type CookieJar,
  type RecordedResponse,
  type Recording,
} from '../../tools/record/contract-types.js';

export type { ContractRequest, RecordedCookie, RecordedResponse, RecordedStep, Recording } from '../../tools/record/contract-types.js';

const VOLATILE = /^id$|_id$|_at$|hash$|^access_token$/;

// null stays null (absent is not the same as present); a timestamp keeps its shape but loses its digits and its
// fraction, whose length follows the clock (Python prints none when the microseconds are 0)
function maskValue(k: string, x: unknown): unknown {
  if (x === null) return null;
  if (k.endsWith('_at') && typeof x === 'string') return x.replace(/\.\d+/, '').replace(/\d/g, '0');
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

/** A step where Node answers differently from the recording on purpose: `why` names the finding, `expect` gives Node's answer. */
export type PlannedDifference = { why: string; expect: (recorded: RecordedResponse) => RecordedResponse };
export type PlannedDifferences = Record<string, PlannedDifference>;

const asList = (h: unknown): string[] => (Array.isArray(h) ? h.map(String) : h === undefined ? [] : [String(h)]);

export async function replayRecording(
  app: FastifyInstance,
  rec: Recording,
  planned: PlannedDifferences = {},
): Promise<{ name: string; ok: boolean; diff?: string }[]> {
  const jar: CookieJar = new Map();
  const results: { name: string; ok: boolean; diff?: string }[] = [];
  for (const { name, request, response } of rec.steps) {
    const res = await app.inject({
      method: request.method,
      url: request.path,
      headers: requestHeaders(request, jar),
      ...(request.body !== undefined ? { payload: JSON.stringify(request.body) } : {}),
    });
    const cookies = asList(res.headers['set-cookie']).map(parseSetCookie);
    updateJar(jar, cookies);
    const got = readBody(String(res.headers['content-type'] ?? ''), res.body);
    const actual = { status: res.statusCode, contentType: got.contentType, body: maskVolatile(got.body), setCookies: cookies.map(maskCookie) };
    const want = planned[name]?.expect(response) ?? response;
    const expected = { status: want.status, contentType: want.contentType, body: maskVolatile(want.body), setCookies: want.setCookies ?? [] };
    const same = isDeepStrictEqual(actual, expected);
    results.push(same ? { name, ok: true } : { name, ok: false, diff: `expected ${JSON.stringify(expected)}\nactual   ${JSON.stringify(actual)}` });
  }
  return results;
}

// 422 redaction: FastAPI echoes a missing field's parent object, and any password; Node echoes neither
export const nullInputs = (r: RecordedResponse): RecordedResponse => {
  const { detail } = r.body as { detail: Record<string, unknown>[] };
  return { ...r, body: { detail: detail.map((d) => ({ ...d, input: null })) } };
};

// Starlette sends an empty 204 with a JSON content type; Node sends none, as HTTP says a 204 has no content
export const noContentType = (r: RecordedResponse): RecordedResponse => ({ ...r, contentType: '' });
