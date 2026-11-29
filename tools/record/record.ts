import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readBody, type ContractRequest, type Recording } from '../../test/helpers/contract.js';

export async function recordPhase(
  phase: string,
  baseUrl = 'http://localhost:8000',
  rootDir = process.cwd(),
): Promise<Recording> {
  const dir = `${rootDir}/test/contract/${phase}`;
  const requests = JSON.parse(await readFile(`${dir}/requests.json`, 'utf8')) as ContractRequest[];
  const steps: Recording['steps'] = [];
  for (const request of requests) {
    const hasBody = request.body !== undefined;
    const res = await fetch(baseUrl + request.path, {
      method: request.method,
      ...(hasBody ? { body: JSON.stringify(request.body), headers: { 'content-type': 'application/json' } } : {}),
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
  const rec = await recordPhase(phase);
  console.log(`recorded ${rec.steps.length} step(s) for ${phase}`);
}
