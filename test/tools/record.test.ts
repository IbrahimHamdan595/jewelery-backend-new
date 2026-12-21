import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { startFeedStub } from '../../tools/ref/feed-stub.js';
import { captureVars, fillPath, multipartBody } from '../../tools/record/contract-types.js';
import { maskTokens, recordPhase } from '../../tools/record/record.js';
import { replayRecording } from '../helpers/contract.js';

const baseOf = (server: FastifyInstance) => `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;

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
      const rec = await recordPhase('p', baseOf(server), root);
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
      const rec = await recordPhase('p', baseOf(server), root);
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
      const rec = await recordPhase('p', baseOf(server), root);
      expect(rec.steps[0]?.response.status).toBe(302);
    } finally {
      await server.close();
    }
  });

  it('keeps cookies between steps, records Set-Cookie with the value masked, sends default and step headers', async () => {
    const server = Fastify();
    server.post('/login', async (_req, reply) =>
      reply.header('set-cookie', 'mz_token=tok123; HttpOnly; Max-Age=60; Path=/; SameSite=lax').send({ ok: true }),
    );
    server.get('/echo', async (req) => ({ cookie: req.headers.cookie ?? null, ua: req.headers['user-agent'], xff: req.headers['x-forwarded-for'] ?? null }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([
      { name: 'login', method: 'POST', path: '/login', body: {} },
      { name: 'echo', method: 'GET', path: '/echo', headers: { 'x-forwarded-for': '203.0.113.7' } },
      { name: 'bare', method: 'GET', path: '/echo', cookies: 'none' },
    ]);
    try {
      const rec = await recordPhase('p', baseOf(server), root);
      expect(rec.steps[0]?.response.setCookies).toEqual([
        { name: 'mz_token', value: '<masked>', attributes: { httponly: true, 'max-age': '60', path: '/', samesite: 'lax' } },
      ]);
      expect(JSON.stringify(rec.steps[0])).not.toContain('tok123');
      expect(rec.steps[1]?.response.body).toEqual({ cookie: '<masked>', ua: 'jewelry-contract', xff: '203.0.113.7' });
      expect(rec.steps[2]?.response.body).toEqual({ cookie: null, ua: 'jewelry-contract', xff: null });
    } finally {
      await server.close();
    }
  });

  it("an upload step is sent as multipart with the fixture's bytes", async () => {
    const server = Fastify();
    server.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    server.post('/up', async (req) => ({ type: req.headers['content-type'], length: (req.body as Buffer).length }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const upload = { field: 'file', filename: 'ring.png', contentType: 'image/png', fixture: 'png' } as const;
    const root = await phaseDir([{ name: 'up', method: 'POST', path: '/up', upload }]);
    try {
      const rec = await recordPhase('p', baseOf(server), root);
      const sent = multipartBody(upload);
      expect(rec.steps[0]?.response.body).toEqual({ type: sent.headers['content-type'], length: sent.payload.length });
    } finally {
      await server.close();
    }
  });

  it('masks tokens in the body, by key or by JWT shape, at any depth: no eyJ string reaches the file', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln';
    const server = Fastify();
    server.get('/t', async () => ({ access_token: jwt, token: 'opaque', user: { id: 'u1' }, list: [{ note: jwt }] }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([{ name: 't', method: 'GET', path: '/t' }]);
    try {
      const rec = await recordPhase('p', baseOf(server), root);
      expect(rec.steps[0]?.response.body).toEqual({ access_token: '<masked>', token: '<masked>', user: { id: 'u1' }, list: [{ note: '<masked>' }] });
      expect(await readFile(`${root}/test/contract/p/recording.json`, 'utf8')).not.toContain('eyJ');
    } finally {
      await server.close();
    }
  });

  it('keeps token_type: "bearer" (a contract value, not a secret) while masking the token beside it', () => {
    expect(maskTokens({ access_token: 'opaque', token_type: 'bearer' })).toEqual({ access_token: '<masked>', token_type: 'bearer' });
  });

  it('masks every string under a secret-looking key (password, secret, authorization, cookie), and arrays element-wise under one', async () => {
    const server = Fastify();
    server.get('/s', async () => ({
      password: 'hunter2',
      client_secret: 's',
      nested: { Authorization: 'Bearer abc', set_cookie: 'a=b' },
      tokens: ['one', 'two'],
      token_version: 3,
      name: 'Sara',
    }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([{ name: 's', method: 'GET', path: '/s' }]);
    try {
      const rec = await recordPhase('p', baseOf(server), root);
      expect(rec.steps[0]?.response.body).toEqual({
        password: '<masked>',
        client_secret: '<masked>',
        nested: { Authorization: '<masked>', set_cookie: '<masked>' },
        tokens: ['<masked>', '<masked>'],
        token_version: 3,
        name: 'Sara',
      });
    } finally {
      await server.close();
    }
  });

  it('no checked-in recording contains a token, and there is at least one recording to check', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const files = readdirSync('test/contract', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('recording.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(readFileSync(`test/contract/${f}`, 'utf8'), f).not.toContain('eyJ');
  });

  it('waits pauseMs before a step', async () => {
    const server = Fastify();
    server.get('/j', async () => ({ a: 1 }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([{ name: 'slow', method: 'GET', path: '/j', pauseMs: 200 }]);
    try {
      const t0 = performance.now();
      await recordPhase('p', baseOf(server), root);
      expect(performance.now() - t0).toBeGreaterThanOrEqual(190);
    } finally {
      await server.close();
    }
  });

  it('a step with feed switches the stub before it is sent', async () => {
    const stub = await startFeedStub();
    vi.stubEnv('FEED_STUB_URL', stub.controlUrl);
    const server = Fastify();
    server.get('/g', async () => ({ goldapi: (await fetch(stub.goldapiUrl)).status }));
    await server.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([
      { name: 'up', method: 'GET', path: '/g', feed: 'up' },
      { name: 'down', method: 'GET', path: '/g', feed: 'down' },
    ]);
    try {
      const rec = await recordPhase('p', baseOf(server), root);
      expect(rec.steps.map((s) => s.response.body)).toEqual([{ goldapi: 200 }, { goldapi: 503 }]);
    } finally {
      vi.unstubAllEnvs();
      await server.close();
      await stub.close();
    }
  });

  // each app knows only the ids it made, as Python and Node do
  const idServer = (prefix: string) => {
    const app = Fastify();
    const made = new Set<string>();
    app.post('/things', async (_req, reply) => {
      const id = `${prefix}-${made.size + 1}`;
      made.add(id);
      return reply.code(201).send({ id, lines: [{ id: `${id}-line` }] });
    });
    app.get('/things/:id/lines/:line', async (req, reply) => {
      const { id, line } = req.params as { id: string; line: string };
      return made.has(id) && line === `${id}-line` ? { id, found: true } : reply.code(404).send({ detail: 'Not Found' });
    });
    app.post('/links', async (req, reply) => {
      const { thing, lines } = req.body as { thing: string; lines: string[] };
      return made.has(thing) && lines[0] === `${thing}-line` ? { found: true } : reply.code(422).send({ detail: 'Unknown thing' });
    });
    return app;
  };

  it("a captured id fills the next step's body on both sides, unencoded", async () => {
    const py = idServer('py/1');
    await py.listen({ port: 0, host: '127.0.0.1' });
    const body = { thing: '{thing}', lines: ['{line}'] };
    const root = await phaseDir([
      { name: 'make', method: 'POST', path: '/things', body: {}, capture: { thing: 'id', line: 'lines.0.id' } },
      { name: 'link', method: 'POST', path: '/links', body },
    ]);
    const node = idServer('node/1');
    try {
      const rec = await recordPhase('p', baseOf(py), root);
      expect(rec.steps[1]?.request.body).toEqual(body);
      expect(rec.steps[1]?.response).toEqual({ status: 200, contentType: 'application/json', body: { found: true } });
      expect(await replayRecording(node, rec)).toEqual([
        { name: 'make', ok: true },
        { name: 'link', ok: true },
      ]);
    } finally {
      await py.close();
      await node.close();
    }
  });

  it("a captured id fills the next step's path on both sides", async () => {
    const py = idServer('py');
    await py.listen({ port: 0, host: '127.0.0.1' });
    const root = await phaseDir([
      { name: 'make', method: 'POST', path: '/things', body: {}, capture: { thing: 'id', line: 'lines.0.id' } },
      { name: 'read', method: 'GET', path: '/things/{thing}/lines/{line}' },
    ]);
    const node = idServer('node');
    try {
      const rec = await recordPhase('p', baseOf(py), root);
      expect(rec.steps[1]?.request.path).toBe('/things/{thing}/lines/{line}');
      expect(rec.steps[1]?.response).toEqual({ status: 200, contentType: 'application/json', body: { id: 'py-1', found: true } });
      expect(await replayRecording(node, rec)).toEqual([
        { name: 'make', ok: true },
        { name: 'read', ok: true },
      ]);
    } finally {
      await py.close();
      await node.close();
    }
  });

  it('an unknown {name} throws', () => {
    expect(() => fillPath('/x/{nope}', new Map([['other', 'a']]))).toThrow('unknown capture {nope}');
    expect(fillPath('/x/{a}/{a}', new Map([['a', 'b/c']]))).toBe('/x/b%2Fc/b%2Fc');
  });

  it('a capture path missing from the body throws', () => {
    const vars = new Map<string, string>();
    captureVars({ lines: [{ id: 'l1' }] }, { line: 'lines.0.id' }, vars);
    expect(vars.get('line')).toBe('l1');
    for (const body of [{ detail: 'Not Found' }, { lines: [] }, 'text', null]) {
      expect(() => captureVars(body, { line: 'lines.0.id' }, vars), JSON.stringify(body)).toThrow('capture {line}: no "lines.0.id" in the answer');
    }
    expect(() => captureVars({ id: { nested: 1 } }, { x: 'id' }, vars)).toThrow('capture {x}: no "id" in the answer');
  });

  it('an unreachable stub fails the recording with the start hint', async () => {
    vi.stubEnv('FEED_STUB_URL', 'http://127.0.0.1:1');
    const root = await phaseDir([{ name: 'up', method: 'GET', path: '/g', feed: 'up' }]);
    try {
      await expect(recordPhase('p', 'http://127.0.0.1:1', root)).rejects.toThrow(
        'feed stub not reachable at http://127.0.0.1:1: start npx tsx tools/ref/feed-stub.ts',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
