import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { assertPhase } from '../phase.js';
import { readBody, type ContractRequest, type Recording } from '../../test/helpers/contract.js';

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
  const steps: Recording['steps'] = [];
  for (const request of requests) {
    if (!request.path.startsWith('/')) throw new Error(`request "${request.name}": path must start with "/"`);
    const hasBody = request.body !== undefined;
    const res = await fetch(baseUrl + request.path, {
      method: request.method,
      redirect: 'manual',
      ...(hasBody ? { body: JSON.stringify(request.body), headers: { 'content-type': 'application/json' } } : {}),
    }).catch((e: unknown) => {
      const why = e instanceof Error && e.cause instanceof Error ? e.cause.message : String(e);
      throw new Error(`cannot reach ${baseUrl} at step "${request.name}": ${why}`);
    });
    const { contentType, body } = readBody(res.headers.get('content-type') ?? '', await res.text());
    steps.push({ name: request.name, request, response: { status: res.status, contentType, body } });
  }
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
