import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { maskCookie, parseSetCookie, readBody, requestHeaders, updateJar } from '../../../tools/record/contract-types.js';
import { maskVolatile, replayRecording, type RecordedResponse, type Recording } from '../../helpers/contract.js';

describe('maskVolatile', () => {
  it('maskVolatile masks id, *_id, *_at, *hash, access_token at any depth and leaves other keys', () => {
    const input = {
      id: 'a',
      user: { actor_user_id: 'b', created_at: '2026-01-02', name: 'n' },
      entry_hash: 'h',
      items: [{ id: 'x' }],
    };
    const copy = structuredClone(input);
    expect(maskVolatile(input)).toEqual({
      id: '<masked>',
      user: { actor_user_id: '<masked>', created_at: '0000-00-00', name: 'n' },
      entry_hash: '<masked>',
      items: [{ id: '<masked>' }],
    });
    expect(input).toEqual(copy);
  });
});

describe('maskVolatile details', () => {
  it('null stays null, also for volatile keys', () => {
    expect(maskVolatile({ id: null, closed_at: null, entry_hash: 'h' })).toEqual({ id: null, closed_at: null, entry_hash: '<masked>' });
  });

  it('*_at keeps the timestamp shape without digits or fraction, whose length follows the clock', () => {
    expect(maskVolatile({ created_at: '2026-11-29T10:20:30.123Z', n_at: 5 })).toEqual({
      created_at: '0000-00-00T00:00:00Z',
      n_at: '<masked>',
    });
    const python = maskVolatile({ occurred_at: '2026-11-29T10:20:30.123456+00:00' });
    expect(maskVolatile({ occurred_at: '2026-11-29T10:20:30+00:00' })).toEqual(python);
  });
});

describe('set-cookie handling', () => {
  it('reads Starlette and @fastify/cookie headers to the same masked form', () => {
    const python = maskCookie(parseSetCookie('mz_token=abc.def; HttpOnly; Max-Age=28800; Path=/; SameSite=lax'));
    const node = maskCookie(parseSetCookie('mz_token=xyz; Max-Age=28800; Path=/; HttpOnly; SameSite=Lax'));
    expect(python).toEqual({ name: 'mz_token', value: '<masked>', attributes: { httponly: true, 'max-age': '28800', path: '/', samesite: 'lax' } });
    expect(node).toEqual(python);
  });

  it('a deletion: Starlette\'s "" and an empty value are both empty; Expires is masked', () => {
    const python = maskCookie(parseSetCookie('mz_token=""; expires=Tue, 01 Dec 2026 12:54:00 GMT; Max-Age=0; Path=/; SameSite=lax'));
    const node = maskCookie(parseSetCookie('mz_token=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax'));
    expect(python).toEqual({ name: 'mz_token', value: '', attributes: { expires: '<masked>', 'max-age': '0', path: '/', samesite: 'lax' } });
    expect(node).toEqual(python);
  });

  it('the jar keeps the latest value and drops deleted cookies; requests carry it unless told not to', () => {
    const jar = new Map<string, string>();
    updateJar(jar, [parseSetCookie('mz_token=one; Path=/')]);
    updateJar(jar, [parseSetCookie('mz_token=two; Path=/')]);
    const req = { name: 'r', method: 'GET' as const, path: '/x' };
    expect(requestHeaders(req, jar)).toEqual({ 'user-agent': 'jewelry-contract', cookie: 'mz_token=two' });
    expect(requestHeaders({ ...req, cookies: 'none' }, jar)).toEqual({ 'user-agent': 'jewelry-contract' });
    expect(requestHeaders({ ...req, method: 'POST', body: {}, headers: { 'user-agent': 'x', 'x-forwarded-for': '203.0.113.7' } }, jar)).toEqual({
      'user-agent': 'x',
      'content-type': 'application/json',
      cookie: 'mz_token=two',
      'x-forwarded-for': '203.0.113.7',
    });
    updateJar(jar, [parseSetCookie('mz_token=; Max-Age=0')]);
    expect(jar.size).toBe(0);
  });
});

const rec = (status: number, body: unknown): Recording => ({
  phase: 'p',
  recordedAt: 'x',
  steps: [{ name: 's', request: { name: 's', method: 'GET', path: '/r' }, response: { status, contentType: 'application/json', body } }],
});

describe('replayRecording', () => {
  const app = Fastify();
  app.get('/r', async () => ({ b: 1, a: { d: 2, c: 3 } }));

  it('matches when object keys come in a different order', async () => {
    const r = await replayRecording(app, rec(200, { a: { c: 3, d: 2 }, b: 1 }));
    expect(r).toEqual([{ name: 's', ok: true }]);
  });

  it('fails with a diff on a changed status or body', async () => {
    for (const bad of [rec(201, { a: { c: 3, d: 2 }, b: 1 }), rec(200, { a: { c: 3, d: 9 }, b: 1 })]) {
      const [r] = await replayRecording(app, bad);
      expect(r?.ok).toBe(false);
      expect(r?.diff).toEqual(expect.stringMatching(/\S/));
    }
  });
});

describe('replayRecording with a session', () => {
  const app = Fastify();
  app.post('/in', async (_req, reply) => reply.header('set-cookie', 'sid=s3cret; Path=/; HttpOnly').send({ ok: true }));
  app.get('/who', async (req) => ({ cookie: req.headers.cookie ?? null }));
  const json = (body: unknown, extra: Partial<RecordedResponse> = {}): RecordedResponse => ({ status: 200, contentType: 'application/json', body, ...extra });
  const signIn = { name: 'in', request: { name: 'in', method: 'POST' as const, path: '/in' } };
  const who = { name: 'who', request: { name: 'who', method: 'GET' as const, path: '/who' } };
  const cookieAttrs = { name: 'sid', value: '<masked>' as const, attributes: { path: '/', httponly: true as const } };

  it('carries cookies between steps and compares Set-Cookie attributes, not values', async () => {
    const r = await replayRecording(app, {
      phase: 'p',
      recordedAt: 'x',
      steps: [
        { ...signIn, response: json({ ok: true }, { setCookies: [cookieAttrs] }) },
        { ...who, response: json({ cookie: 'sid=s3cret' }) },
      ],
    });
    expect(r).toEqual([{ name: 'in', ok: true }, { name: 'who', ok: true }]);
  });

  it('a Set-Cookie the recording does not have is a difference', async () => {
    const [r] = await replayRecording(app, { phase: 'p', recordedAt: 'x', steps: [{ ...signIn, response: json({ ok: true }) }] });
    expect(r?.ok).toBe(false);
  });

  it("a planned difference replaces what is expected for its step, and only that step's", async () => {
    const r = await replayRecording(
      app,
      { phase: 'p', recordedAt: 'x', steps: [{ ...who, response: { status: 401, contentType: 'application/json', body: { detail: 'x' } } }] },
      { who: { why: 'test', expect: () => json({ cookie: null }) } },
    );
    expect(r).toEqual([{ name: 'who', ok: true }]);
  });
});

describe('replayRecording with an attachment', () => {
  const app = Fastify();
  app.get('/f', async (_req, reply) => reply.header('content-disposition', 'attachment; filename="kpis.xlsx"').send({ ok: true }));
  const step = (contentDisposition?: string): Recording => ({
    phase: 'p',
    recordedAt: 'x',
    steps: [{ name: 'f', request: { name: 'f', method: 'GET', path: '/f' }, response: { status: 200, contentType: 'application/json', body: { ok: true }, ...(contentDisposition ? { contentDisposition } : {}) } }],
  });

  it("a recorded step without contentDisposition ignores Node's header", async () => {
    expect(await replayRecording(app, step())).toEqual([{ name: 'f', ok: true }]);
  });

  it('a recorded contentDisposition must match', async () => {
    expect(await replayRecording(app, step('attachment; filename="kpis.xlsx"'))).toEqual([{ name: 'f', ok: true }]);
    const [r] = await replayRecording(app, step('attachment; filename="other.xlsx"'));
    expect(r?.ok).toBe(false);
  });
});

describe('readBody', () => {
  it("readBody marks a PDF '<pdf>' and a non-PDF under application/pdf '<not a pdf>'", () => {
    expect(readBody('application/pdf', '%PDF-1.7\n…')).toEqual({ contentType: 'application/pdf', body: '<pdf>' });
    expect(readBody('application/pdf', 'Internal Server Error')).toEqual({ contentType: 'application/pdf', body: '<not a pdf>' });
    expect(readBody('application/pdf', '')).toEqual({ contentType: 'application/pdf', body: '<not a pdf>' });
    expect(readBody('text/plain', '%PDF-1.7')).toEqual({ contentType: 'text/plain', body: '%PDF-1.7' });
  });
});
