import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../../../src/app.js';
import { loadConfig } from '../../../src/config.js';
import { HttpError } from '../../../src/core/http-errors.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({
    config: loadConfig({ DATABASE_URL: 'postgres://invalid:1/none', ENVIRONMENT: 'test', CORS_ORIGINS: 'http://localhost:3000' }),
  });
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
    expect(d.input).toBe('x');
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
    expect(res.json().detail[0]).toMatchObject({ loc: ['header', 'x-token'], input: 'abc' });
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
});
