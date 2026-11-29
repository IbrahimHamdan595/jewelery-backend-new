import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({
    config: loadConfig({
      DATABASE_URL: 'postgres://invalid:1/none',
      ENVIRONMENT: 'test',
      CORS_ORIGINS: 'http://localhost:3000',
    }),
  });
});
afterAll(() => app.close());

const preflight = (origin: string) =>
  app.inject({
    method: 'OPTIONS',
    url: '/health',
    headers: { origin, 'access-control-request-method': 'GET' },
  });

describe('app', () => {
  it("GET /health → 200 {status:'ok'}", async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('docs routes are absent', async () => {
    for (const url of ['/docs', '/redoc', '/openapi.json']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
    }
  });

  it('CORS allows a listed origin with credentials', async () => {
    const res = await preflight('http://localhost:3000');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('CORS preflight from an unlisted origin → 400 without allow-origin', async () => {
    const res = await preflight('http://evil.test');
    expect(res.statusCode).toBe(400);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
