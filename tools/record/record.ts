import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SECRET_KEY } from '../../src/core/http-errors.js';
import { assertPhase } from '../phase.js';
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
  type RecordedStep,
  type Recording,
} from './contract-types.js';

const JWT_SHAPE = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;

/** A recording is checked in: no session token may reach it, whatever its key, at any depth; a string under a secret-looking key (as in a 422) is masked too. */
export function maskTokens(v: unknown, key = ''): unknown {
  if (Array.isArray(v)) return v.map((x) => maskTokens(x, key));
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskTokens(x, k)]));
  // token_type ("bearer") is part of the frontend contract, not a secret: it stays comparable with Python
  const secretKey = SECRET_KEY.test(key) && key !== 'token_type';
  return typeof v === 'string' && v !== '' && (secretKey || JWT_SHAPE.test(v)) ? '<masked>' : v;
}

async function switchFeed(mode: string): Promise<void> {
  const base = process.env.FEED_STUB_URL ?? 'http://127.0.0.1:8099';
  const res = await fetch(`${base}/__mode/${mode}`, { method: 'PUT' }).catch(() => undefined);
  if (res?.status !== 204) throw new Error(`feed stub not reachable at ${base}: start npx tsx tools/ref/feed-stub.ts`);
}

async function recordStep(baseUrl: string, request: ContractRequest, jar: CookieJar, vars: Map<string, string>): Promise<RecordedStep> {
  if (!request.path.startsWith('/')) throw new Error(`request "${request.name}": path must start with "/"`);
  if (request.pauseMs) await sleep(request.pauseMs);
  if (request.feed) await switchFeed(request.feed);
  const res = await fetch(baseUrl + fillPath(request.path, vars), {
    method: request.method,
    redirect: 'manual',
    headers: requestHeaders(request, jar),
    ...(request.upload ? { body: new Uint8Array(multipartBody(request.upload).payload) } : request.body !== undefined ? { body: JSON.stringify(fillBody(request.body, vars)) } : {}),
  }).catch((e: unknown) => {
    const why = e instanceof Error && e.cause instanceof Error ? e.cause.message : String(e);
    throw new Error(`cannot reach ${baseUrl} at step "${request.name}": ${why}`);
  });
  const cookies = res.headers.getSetCookie().map(parseSetCookie);
  updateJar(jar, cookies);
  const { contentType, body } = await readAnswer(res.headers.get('content-type') ?? '', new Uint8Array(await res.arrayBuffer()));
  captureVars(body, request.capture, vars);
  // cookies are recorded in maskCookie's form, and tokens in the body are masked by maskTokens
  const setCookies = cookies.length ? { setCookies: cookies.map(maskCookie) } : {};
  const disposition = res.headers.get('content-disposition');
  const contentDisposition = disposition ? { contentDisposition: disposition } : {};
  return { name: request.name, request, response: { status: res.status, contentType, body: maskTokens(body), ...setCookies, ...contentDisposition } };
}

export async function recordPhase(
  phase: string,
  baseUrl = 'http://localhost:8000',
  rootDir = process.cwd(),
): Promise<Recording> {
  assertPhase(phase);
  const dir = `${rootDir}/test/contract/${phase}`;
  const requestsPath = `${dir}/requests.json`;
  const text = await readFile(requestsPath, 'utf8').catch(() => {
    throw new Error(`no requests.json for phase ${phase} at ${requestsPath}`);
  });
  const requests = JSON.parse(text) as ContractRequest[];
  const jar: CookieJar = new Map(); // one session across the steps: a login step's cookie goes with the steps after it
  const vars = new Map<string, string>(); // ids captured from earlier answers, for later paths
  const steps: RecordedStep[] = [];
  for (const request of requests) steps.push(await recordStep(baseUrl, request, jar, vars));
  const recording: Recording = { phase, recordedAt: new Date().toISOString(), steps };
  await writeFile(`${dir}/recording.json`, JSON.stringify(recording, null, 2) + '\n');
  return recording;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const phase = process.argv[2];
  if (!phase) {
    console.error('usage: npm run record -- <phase>');
    process.exit(1);
  }
  try {
    const rec = await recordPhase(phase);
    console.log(`recorded ${rec.steps.length} step(s) for ${phase}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}
