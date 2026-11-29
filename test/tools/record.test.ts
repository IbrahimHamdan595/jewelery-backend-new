import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { recordPhase } from '../../tools/record/record.js';

describe('recordPhase', () => {
  const dirs: string[] = [];
  afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

  it('records status, media type and parsed body', async () => {
    const server = Fastify();
    server.get('/j', async () => ({ a: 1 }));
    server.get('/t', async (_req, reply) => reply.type('text/plain; charset=utf-8').send('hello'));
    server.post('/e', async (req) => ({ got: req.body }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await mkdtemp(join(tmpdir(), 'rec-'));
    dirs.push(root);
    await mkdir(`${root}/test/contract/p`, { recursive: true });
    await writeFile(
      `${root}/test/contract/p/requests.json`,
      JSON.stringify([
        { name: 'j', method: 'GET', path: '/j' },
        { name: 't', method: 'GET', path: '/t' },
        { name: 'e', method: 'POST', path: '/e', body: { x: 1 } },
      ]),
    );
    try {
      const rec = await recordPhase('p', `http://127.0.0.1:${(server.server.address() as { port: number }).port}`, root);
      expect(rec.steps.map((s) => s.response)).toEqual([
        { status: 200, contentType: 'application/json', body: { a: 1 } },
        { status: 200, contentType: 'text/plain', body: 'hello' },
        { status: 200, contentType: 'application/json', body: { got: { x: 1 } } },
      ]);
      const written = await readFile(`${root}/test/contract/p/recording.json`, 'utf8');
      expect(JSON.parse(written)).toEqual(rec);
      expect(written.endsWith('}\n')).toBe(true);
    } finally {
      await server.close();
    }
  });

  const phaseDir = async (requests?: unknown): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), 'rec-'));
    dirs.push(root);
    await mkdir(`${root}/test/contract/p`, { recursive: true });
    if (requests) await writeFile(`${root}/test/contract/p/requests.json`, JSON.stringify(requests));
    return root;
  };

  it('an unreachable base URL names the URL and the step', async () => {
    const root = await phaseDir([{ name: 'ping', method: 'GET', path: '/x' }]);
    await expect(recordPhase('p', 'http://127.0.0.1:1', root)).rejects.toThrow(/cannot reach http:\/\/127\.0\.0\.1:1 at step "ping"/);
  });

  it('a missing requests.json names the phase and the path', async () => {
    const root = await phaseDir();
    await expect(recordPhase('p', 'http://127.0.0.1:1', root)).rejects.toThrow(
      `no requests.json for phase p at ${root}/test/contract/p/requests.json`,
    );
  });

  it('records a non-2xx answer instead of failing', async () => {
    const server = Fastify();
    server.get('/missing', async (_req, reply) => reply.code(404).send({ detail: 'Not Found' }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([{ name: 'm', method: 'GET', path: '/missing' }]);
    try {
      const rec = await recordPhase('p', `http://127.0.0.1:${(server.server.address() as { port: number }).port}`, root);
      expect(rec.steps[0]?.response).toEqual({ status: 404, contentType: 'application/json', body: { detail: 'Not Found' } });
    } finally {
      await server.close();
    }
  });

  it.each(['../x', 'a/b', '', 'a..b', 'p q'])('refuses the phase name %j', async (phase) => {
    await expect(recordPhase(phase, 'http://127.0.0.1:1', await phaseDir())).rejects.toThrow(/invalid phase name/);
  });

  it('refuses a request path that does not start with a slash', async () => {
    const root = await phaseDir([{ name: 'evil', method: 'GET', path: '@evil.example/x' }]);
    await expect(recordPhase('p', 'http://127.0.0.1:1', root)).rejects.toThrow(/path must start with "\/"/);
  });

  it('records a redirect as is instead of following it', async () => {
    const server = Fastify();
    server.get('/go', async (_req, reply) => reply.redirect('/elsewhere', 302));
    server.get('/elsewhere', async () => ({ followed: true }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([{ name: 'go', method: 'GET', path: '/go' }]);
    try {
      const rec = await recordPhase('p', `http://127.0.0.1:${(server.server.address() as { port: number }).port}`, root);
      expect(rec.steps[0]?.response.status).toBe(302);
    } finally {
      await server.close();
    }
  });
});
