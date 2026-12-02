import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { testConfig } from '../../helpers/app.js';
import { replayRecording, type Recording } from '../../helpers/contract.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ config: testConfig() });
});
afterAll(() => app.close());

describe('phase 01 contract', () => {
  it('Node matches the FastAPI recording for phase 01', async () => {
    const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
    const results = await replayRecording(app, rec);
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r, r.diff).toMatchObject({ ok: true });
  });
});
