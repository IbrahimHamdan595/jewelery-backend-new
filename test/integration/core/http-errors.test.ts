import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../../../src/app.js';
import { loadConfig } from '../../../src/config.js';
import { HttpError } from '../../../src/core/http-errors.js';

let app: FastifyInstance;
const logged = { warn: vi.fn(), error: vi.fn() };
const failWith = (extra: object) => async () => {
  throw Object.assign(new Error('bad'), extra);
};
const probe = z
  .object({ path: z.array(z.union([z.string(), z.number()])), data: z.unknown() })
  .superRefine((v, ctx) => ctx.addIssue({ code: 'custom', path: ['data', ...v.path], message: 'bad' }));

beforeAll(async () => {
  app = await buildApp({
    config: loadConfig({ DATABASE_URL: 'postgres://invalid:1/none', ENVIRONMENT: 'test', CORS_ORIGINS: 'http://localhost:3000' }),
  });
  app.addHook('onRequest', async (req) => {
    req.log.warn = logged.warn as never;
    req.log.error = logged.error as never;
  });
  app.post('/t/probe', { schema: { body: probe } }, async () => ({ ok: true }));
  app.post('/t/symbol', { schema: { body: z.object({}).superRefine((_v, ctx) => ctx.addIssue({ code: 'custom', path: [Symbol('k')], message: 'm' })) } }, async () => ({ ok: true }));
  app.get('/t/params/:id', { schema: { params: z.object({ id: z.coerce.number().int() }) } }, async () => ({ ok: true }));
  app.get('/t/status/:code', async (req) => {
    throw Object.assign(new Error('boom'), { code: 'FST_ERR_X', statusCode: Number((req.params as { code: string }).code) });
  });
  app.get('/t/foreign', failWith({ code: 'FST_ERR_X', statusCode: 400, validation: [{ keyword: 'k', params: {}, message: 'm' }] }));
  app.get('/t/no-context', failWith({ validation: [{ keyword: 'custom', params: { zodPath: ['a'] } }] }));
  app.get('/t/odd-context', failWith({ validationContext: 'weird', validation: [{ keyword: 'custom', params: { zodPath: ['a'] }, message: 'm' }] }));
  app.get('/t/coerce', { schema: { querystring: z.object({ n: z.coerce.number().int() }) } }, async (req) => ({ n: (req.query as { n: unknown }).n }));
  app.get('/t/string', async () => {
    throw new HttpError(409, 'Already closed');
  });
  app.get('/t/object', async () => {
    throw new HttpError(409, { code: 'STALE_RATE_ACK_REQUIRED', message: 'm' });
  });
  app.post('/t/body', { schema: { body: z.object({ new_password: z.string().min(8) }) } }, async () => ({ ok: true }));
  app.get('/t/query', { schema: { querystring: z.object({ limit: z.coerce.number().int().min(1) }) } }, async () => ({ ok: true }));
  app.post('/t/nested', { schema: { body: z.object({ outer: z.object({ inner: z.string() }) }) } }, async () => ({ ok: true }));
  app.post('/t/items', { schema: { body: z.object({ items: z.array(z.object({ name: z.string() })) }) } }, async () => ({ ok: true }));
  app.post('/t/slash', { schema: { body: z.object({ 'a/b': z.string() }) } }, async () => ({ ok: true }));
  app.post('/t/small', { bodyLimit: 10, schema: { body: z.object({ a: z.string() }) } }, async () => ({ ok: true }));
  app.get('/t/header', { schema: { headers: z.object({ 'x-token': z.string().min(5) }) } }, async () => ({ ok: true }));
  app.get('/t/foreign-4xx', failWith({ statusCode: 400 }));
  app.get('/t/auth-header', { schema: { headers: z.object({ authorization: z.string().min(50) }) } }, async () => ({ ok: true }));
  app.get('/t/cookie', { schema: { headers: z.object({ cookie: z.string().min(50) }) } }, async () => ({ ok: true }));
  app.post('/t/login', { schema: { body: z.object({ password: z.string().min(50), email: z.string().min(50), api_token: z.string().min(50), tokens: z.array(z.string().min(50)) }) } }, async () => ({ ok: true }));
  app.get('/t/q-secret', { schema: { querystring: z.object({ client_secret: z.string().min(50) }) } }, async () => ({ ok: true }));
  app.get('/t/plain-header', { schema: { headers: z.object({ 'x-custom': z.string().min(50) }) } }, async () => ({ ok: true }));
  app.post('/t/cookies-ctx', failWith({ validationContext: 'cookies', validation: [{ keyword: 'custom', params: { zodPath: ['sid'] }, message: 'm' }] }));
  app.post('/t/whole-body', { schema: { body: z.object({ a: z.number() }).refine(() => false, { message: 'no' }) } }, async () => ({ ok: true }));
  app.get('/t/boom', async () => {
    throw new Error('secret internals');
  });
  await app.ready();
});
afterAll(() => app.close());

describe('http errors', () => {
  it('HttpError with a string detail', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/string' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Already closed' });
  });

  it('HttpError with an object detail', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/object' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: { code: 'STALE_RATE_ACK_REQUIRED', message: 'm' } });
  });

  it('Zod body validation → 422 list', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/body', payload: { new_password: 'x' } });
    expect(res.statusCode).toBe(422);
    const [d] = res.json().detail;
    expect(d.loc).toEqual(['body', 'new_password']);
    expect(typeof d.msg).toBe('string');
    expect(d.input).toBeNull(); // new_password is secret-like
  });

  it("query validation uses loc 'query'", async () => {
    const res = await app.inject({ method: 'GET', url: '/t/query?limit=0' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0].loc[0]).toBe('query');
  });

  it("malformed JSON body → 422 with loc ['body']", async () => {
    const res = await app.inject({ method: 'POST', url: '/t/body', payload: '{bad', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(422);
    const [d] = res.json().detail;
    expect(d.type).toBe('json_invalid');
    expect(d.loc).toEqual(['body']);
    expect(d.input).toBeNull();
  });

  it("unknown route → 404 {detail:'Not Found'}", async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Not Found' });
  });

  it('uncaught error → 500 text/plain', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.body).toBe('Internal Server Error');
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
  });

  it("header validation uses loc 'header' and reads the input from the request headers", async () => {
    const res = await app.inject({ method: 'GET', url: '/t/header', headers: { 'x-token': 'abc' } });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ loc: ['header', 'x-token'], input: null });
  });

  it('nested body path', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/nested', payload: { outer: { inner: 1 } } });
    expect(res.json().detail[0].loc).toEqual(['body', 'outer', 'inner']);
  });

  it('array index is a number', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/items', payload: { items: [{ name: 'ok' }, { name: 2 }] } });
    const { loc } = res.json().detail[0];
    expect(loc).toEqual(['body', 'items', 1, 'name']);
    expect(typeof loc[2]).toBe('number');
    const res0 = await app.inject({ method: 'POST', url: '/t/items', payload: { items: [{}] } });
    expect(res0.json().detail[0].loc).toEqual(['body', 'items', 0, 'name']);
  });

  it('key containing "/" stays one segment', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/slash', payload: { 'a/b': 1 } });
    expect(res.json().detail[0].loc).toEqual(['body', 'a/b']);
  });

  it('unsupported media type → 415 with string detail', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/body', payload: '<x/>', headers: { 'content-type': 'text/xml' } });
    expect(res.statusCode).toBe(415);
    expect(typeof res.json().detail).toBe('string');
  });

  it('body over bodyLimit → 413 with string detail', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/small', payload: { a: 'x'.repeat(50) } });
    expect(res.statusCode).toBe(413);
    expect(typeof res.json().detail).toBe('string');
  });

  it('the handler receives the parsed (coerced) value, not the raw input', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/coerce?n=5' });
    expect(res.json()).toEqual({ n: 5 });
  });

  it('a valid body passes through to the handler', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/body', payload: { new_password: 'long-enough' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('never echoes secrets: headers, cookies, password-like body and query fields', async () => {
    const hdr = await app.inject({ method: 'GET', url: '/t/auth-header', headers: { authorization: 'Bearer abc' } });
    expect(hdr.json().detail[0]).toMatchObject({ loc: ['header', 'authorization'], input: null });
    const ck = await app.inject({ method: 'GET', url: '/t/cookie', headers: { cookie: 'sid=abc' } });
    expect(ck.json().detail[0]).toMatchObject({ loc: ['header', 'cookie'], input: null });
    const res = await app.inject({ method: 'POST', url: '/t/login', payload: { password: 'hunter2', email: 'a@b.test', api_token: 'tok', tokens: ['t0'] } });
    const byLoc = Object.fromEntries(res.json().detail.map((d: { loc: (string | number)[]; input: unknown }) => [d.loc.join('.'), d.input]));
    expect(byLoc).toEqual({ 'body.password': null, 'body.email': 'a@b.test', 'body.api_token': null, 'body.tokens.0': 't0' });
    expect(res.body).not.toContain('hunter2');
    const q = await app.inject({ method: 'GET', url: '/t/q-secret?client_secret=abc' });
    expect(q.json().detail[0].input).toBeNull();
  });

  it('header and cookie parts never echo, whatever the key is called', async () => {
    const hdr = await app.inject({ method: 'GET', url: '/t/plain-header', headers: { 'x-custom': 'visible?' } });
    expect(hdr.json().detail[0]).toMatchObject({ loc: ['header', 'x-custom'], input: null });
    const ck = await app.inject({ method: 'POST', url: '/t/cookies-ctx', payload: { sid: 'abc' } });
    expect(ck.json().detail[0]).toMatchObject({ loc: ['cookies', 'sid'], input: null });
  });

  it('an error with an empty path echoes the whole body', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/whole-body', payload: { a: 1 } });
    expect(res.json().detail[0]).toMatchObject({ loc: ['body'], input: { a: 1 } });
  });

  it('a 4xx that is not a Fastify error is a plain 500, message hidden', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/foreign-4xx' });
    expect(res.statusCode).toBe(500);
    expect(res.body).toBe('Internal Server Error');
  });

  it("path validation uses loc 'path'", async () => {
    const res = await app.inject({ method: 'GET', url: '/t/params/abc' });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ loc: ['path', 'id'], input: 'abc' });
  });

  it('an empty JSON body is a 422 json_invalid', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/body', payload: '', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'json_invalid', loc: ['body'], input: null });
  });

  it.each([
    ['null parent', null, ['x'], null],
    ['string parent', 'abc', [0], null],
    ['number parent', 5, ['x'], null],
    ['missing key', {}, ['x'], null],
    ['falsy value is kept', { x: 0 }, ['x'], 0],
    ['array index', ['a', 'b'], [1], 'b'],
  ])('input lookup: %s', async (_n, data, path, expected) => {
    const res = await app.inject({ method: 'POST', url: '/t/probe', payload: { path, data } });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ loc: ['body', 'data', ...path], input: expected });
  });

  it('a symbol in the path is printed, not dropped', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/symbol', payload: {} });
    expect(res.json().detail[0].loc).toEqual(['body', 'Symbol(k)']);
  });

  it('a validation error without a context is a body error; an unknown context names itself', async () => {
    const plain = (await app.inject({ method: 'GET', url: '/t/no-context' })).json().detail[0];
    expect(plain).toEqual({ type: 'custom', loc: ['body', 'a'], msg: '', input: null });
    const odd = (await app.inject({ method: 'GET', url: '/t/odd-context' })).json().detail[0];
    expect(odd).toEqual({ type: 'custom', loc: ['weird', 'a'], msg: 'm', input: null });
  });

  it('a non-Zod validation error is a plain client error', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/foreign' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ detail: 'bad' });
  });

  it.each([
    [400, 400],
    [418, 418],
    [499, 499],
    [399, 500],
    [500, 500],
    [503, 500],
  ])('an error with status %i answers %i', async (thrown, answered) => {
    const res = await app.inject({ method: 'GET', url: `/t/status/${thrown}` });
    expect(res.statusCode).toBe(answered);
    if (answered === 500) expect(res.body).toBe('Internal Server Error');
    else expect(res.json()).toEqual({ detail: 'boom' });
  });

  it('client errors are logged as warnings, server errors as errors, with the request id', async () => {
    logged.warn.mockClear();
    logged.error.mockClear();
    await app.inject({ method: 'GET', url: '/t/status/400' });
    expect(logged.warn).toHaveBeenCalledWith({ err: expect.any(Error), reqId: expect.any(String) }, 'client error');
    expect(logged.error).not.toHaveBeenCalled();
    await app.inject({ method: 'GET', url: '/t/boom' });
    expect(logged.error).toHaveBeenCalledWith({ err: expect.any(Error), reqId: expect.any(String) }, 'unhandled error');
  });
});
