import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { expect } from 'vitest';
import { hashPassword } from '../../src/core/password.js';
import type { Db } from '../../src/db/client.js';
import { users } from '../../src/db/schema.js';
import {
  captureVars,
  fillBody,
  fillPath,
  maskCookie,
  multipartBody,
  parseSetCookie,
  readAnswer,
  requestHeaders,
  updateJar,
  type ContractRequest,
  type CookieJar,
  type RecordedCookie,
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

/** Keys Node adds that Python's models lack: a lot's `label`, a ledger entry's `actor_name` and `ref_label`, a stock item's `held_qty`,
 *  an order line's `product_name_ar`. */
const nodeOnly = (o: object, k: string) =>
  ('weight_remaining_grams' in o && k === 'label') || ('event_type' in o && 'payload' in o && (k === 'actor_name' || k === 'ref_label')) || ('on_hand_qty' in o && k === 'held_qty') || ('gold_rate_at_sale' in o && k === 'product_name_ar');

/** Drops the Node-only keys at any depth; every replay applies it, so recordings stay Python's. */
export function dropNodeOnly(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropNodeOnly);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !nodeOnly(v, k)).map(([k, x]) => [k, dropNodeOnly(x)]));
  }
  return v;
}

/** A step where Node answers differently from the recording on purpose: `why` names the finding, `expect` gives Node's answer. */
export type PlannedDifference = { why: string; expect: (recorded: RecordedResponse) => RecordedResponse };
export type PlannedDifferences = Record<string, PlannedDifference>;

const asList = (h: unknown): string[] => (Array.isArray(h) ? h.map(String) : h === undefined ? [] : [String(h)]);

type Mask = (body: unknown) => unknown;
export type Answer = Awaited<ReturnType<FastifyInstance['inject']>>;

const comparable = (r: { contentType: string; body: unknown; contentDisposition?: string }, status: number, setCookies: RecordedCookie[], mask: Mask) => ({
  status,
  contentType: r.contentType,
  body: mask(dropNodeOnly(maskVolatile(r.body))),
  setCookies,
  ...('contentDisposition' in r ? { contentDisposition: r.contentDisposition } : {}),
});

const wantedFor = (p: PlannedDifference | undefined, recorded: RecordedResponse, mask: Mask) => {
  const want = p?.expect(recorded) ?? recorded;
  return comparable(want, want.status, want.setCookies ?? [], mask);
};

const injectStep = (app: FastifyInstance, request: ContractRequest, jar: CookieJar, vars: Map<string, string>) =>
  app.inject({
    method: request.method,
    url: fillPath(request.path, vars),
    headers: requestHeaders(request, jar),
    ...(request.upload ? { payload: multipartBody(request.upload).payload } : request.body !== undefined ? { payload: JSON.stringify(fillBody(request.body, vars)) } : {}),
  });

export async function replayRecording(
  app: FastifyInstance,
  rec: Recording,
  planned: PlannedDifferences = {},
  hooks: {
    beforeStep?(r: ContractRequest): void | Promise<void>;
    /** May send follow-up requests (same jar and vars) and answer for the step in its place; the step's own cookies still count. */
    afterStep?(r: ContractRequest, res: Answer, send: (r: ContractRequest) => Promise<Answer>): Promise<Answer | void>;
    mask?: Mask;
  } = {},
): Promise<{ name: string; ok: boolean; diff?: string }[]> {
  const jar: CookieJar = new Map();
  const vars = new Map<string, string>(); // Node's own ids, captured as the recorder captured Python's
  const results: { name: string; ok: boolean; diff?: string }[] = [];
  const mask = hooks.mask ?? ((b: unknown) => b); // applied to both sides, after maskVolatile
  for (const { name, request, response } of rec.steps) {
    await hooks.beforeStep?.(request);
    const first = await injectStep(app, request, jar, vars);
    const cookies = asList(first.headers['set-cookie']).map(parseSetCookie);
    updateJar(jar, cookies);
    const res = (await hooks.afterStep?.(request, first, (r) => injectStep(app, r, jar, vars))) ?? first;
    const read = await readAnswer(String(res.headers['content-type'] ?? ''), res.rawPayload);
    captureVars(read.body, request.capture, vars);
    const expected = wantedFor(planned[name], response, mask);
    results.push(stepResult(name, expected, comparableAnswer(res, read, expected, cookies, mask)));
  }
  return results;
}

function comparableAnswer(res: Answer, read: Awaited<ReturnType<typeof readAnswer>>, expected: object, cookies: ReturnType<typeof parseSetCookie>[], mask: Mask) {
  // the header counts only where the recording has it, so earlier recordings compare as before
  const disposition = 'contentDisposition' in expected ? { contentDisposition: String(res.headers['content-disposition'] ?? '') } : {};
  return comparable({ ...read, ...disposition }, res.statusCode, cookies.map(maskCookie), mask);
}

const stepResult = (name: string, expected: unknown, actual: unknown): { name: string; ok: boolean; diff?: string } =>
  isDeepStrictEqual(actual, expected) ? { name, ok: true } : { name, ok: false, diff: `expected ${JSON.stringify(expected)}\nactual   ${JSON.stringify(actual)}` };

// 422 redaction: FastAPI echoes a missing field's parent object, and any password; Node echoes neither
export const nullInputs = (r: RecordedResponse): RecordedResponse => {
  const { detail } = r.body as { detail: Record<string, unknown>[] };
  return { ...r, body: { detail: detail.map((d) => ({ ...d, input: null })) } };
};

// Starlette sends an empty 204 with a JSON content type; Node sends none, as HTTP says a 204 has no content
export const noContentType = (r: RecordedResponse): RecordedResponse => ({ ...r, contentType: '' });

// Pydantic's 422 as Node words it; a string is a body field, an array the whole loc (['body', 'lines', 0, 'money_debit'])
export const node422 =
  (field: string | (string | number)[], type: string, msg: string, input: unknown, ctx?: Record<string, unknown>) => (): RecordedResponse => ({
    status: 422,
    contentType: 'application/json',
    body: { detail: [{ type, loc: typeof field === 'string' ? ['body', field] : field, msg, input, ...(ctx ? { ctx } : {}) }] },
  });

/** The reference's own three users (reset-ref.sql): ids, emails, names, roles, is_active and created_at, with the hash of Reference-Pass-2026. */
export async function seedReferenceUsers(db: Db): Promise<void> {
  const passwordHash = await hashPassword('Reference-Pass-2026');
  const user = (id: string, email: string, name: string, role: 'ADMIN' | 'CASHIER', isActive: boolean, second: string) =>
    ({ id, email, name, role, isActive, passwordHash, tokenVersion: 0, createdAt: `2026-01-01 00:00:${second}+00` });
  await db.insert(users).values([
    user('ref_admin_0000000000000000000001', 'owner@example.com', 'Store Owner', 'ADMIN', true, '00'),
    user('ref_cashier_000000000000000000001', 'cashier@example.com', 'Cashier', 'CASHIER', true, '01'),
    user('ref_cashier_000000000000000000002', 'disabled@example.com', 'Disabled Cashier', 'CASHIER', false, '02'),
  ]);
}

/** Runs a seed file (one or many statements, a DO block included) as a simple query on its own connection. */
export async function runSqlFile(url: string, path: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(await readFile(path, 'utf8'));
  } finally {
    await client.end();
  }
}

// A register row must point at a real test line (it/test/describe, an it.each call, or a case row). A commented line never pins, and nothing skipped does
const PINNING_LINE = /\b(it|test|describe)(\.each\(.*\))?\(|^\s*\[/;
const SKIPPED = /\.(skip\w*|todo|fails|runIf)/;

/** Asserts every register entry is pinned by a file that exists, holding each named test on a live (not skipped) line. */
export function expectPinned(register: { why: string; pinnedBy: string; tests: string[] }[]): void {
  for (const d of register) {
    expect(existsSync(d.pinnedBy), d.pinnedBy).toBe(true);
    expect(d.tests.length, d.why).toBeGreaterThan(0);
    const lines = readFileSync(d.pinnedBy, 'utf8').split('\n');
    for (const t of d.tests) expect(lines.some((l) => l.includes(t) && PINNING_LINE.test(l) && !SKIPPED.test(l) && !/^\s*(\/\/|\*)/.test(l)), `${d.pinnedBy}: ${t}`).toBe(true);
  }
}
