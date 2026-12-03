import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';

const JWT_SECRET = 'test-only-jwt-secret';
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({
    config: loadConfig({
      DATABASE_URL: 'postgres://invalid:1/none',
      ENVIRONMENT: 'test',
      CORS_ORIGINS: 'http://localhost:3000',
      JWT_SECRET,
      GOLD_POLLER_ENABLED: 'false',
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

  it('every answer says X-Content-Type-Options: nosniff, errors and refusals included (ZAP 10021)', async () => {
    const answers = [
      await app.inject({ method: 'GET', url: '/health' }),
      await app.inject({ method: 'GET', url: '/nope' }),
      await preflight('http://evil.example'),
    ];
    expect(answers.map((r) => [r.statusCode, r.headers['x-content-type-options']])).toEqual([
      [200, 'nosniff'],
      [404, 'nosniff'],
      [400, 'nosniff'],
    ]);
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

  it('a simple request from an unlisted origin gets no allow-origin', async () => {
    const res = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'http://evil.test' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('only an OPTIONS preflight is refused: GET with the preflight header from an unlisted origin passes', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://evil.test', 'access-control-request-method': 'GET' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('a refused preflight says why, as text', async () => {
    const res = await preflight('http://evil.test');
    expect(res.body).toBe('Disallowed CORS origin');
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
  });

  it('response schemas use the Zod serializer', async () => {
    const a = await buildApp({ config: loadConfig({ DATABASE_URL: 'postgres://x/y', ENVIRONMENT: 'test', JWT_SECRET, GOLD_POLLER_ENABLED: 'false' }) });
    a.get('/s', { schema: { response: { 200: z.object({ n: z.number() }) } } }, async () => ({ n: 1 }));
    try {
      const res = await a.inject({ method: 'GET', url: '/s' });
      expect(res.json()).toEqual({ n: 1 });
    } finally {
      await a.close();
    }
  });

  it('logger level comes from config, silent only under ENVIRONMENT=test', async () => {
    const level = async (environment: string, logLevel?: string): Promise<string> => {
      const a = await buildApp({
        config: loadConfig({ DATABASE_URL: 'postgres://x/y', ENVIRONMENT: environment, JWT_SECRET, GOLD_POLLER_ENABLED: 'false', ...(logLevel ? { LOG_LEVEL: logLevel } : {}) }),
      });
      try {
        return a.log.level;
      } finally {
        await a.close();
      }
    };
    expect(await level('test', 'debug')).toBe('silent');
    expect(await level(' TEST ', 'debug')).toBe('silent');
    expect(await level('dev', 'debug')).toBe('debug');
    expect(await level('dev')).toBe('info');
  });

  it('the auth routes sit under /api, as the frontend proxy expects', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Not authenticated' });
    expect((await app.inject({ method: 'GET', url: '/auth/me' })).statusCode).toBe(404);
  });

  it('refuses to start on a session setup that could not accept its own tokens', async () => {
    await expect(buildApp({ config: loadConfig({ DATABASE_URL: 'postgres://x/y', ENVIRONMENT: 'test' }) })).rejects.toThrow(
      'JWT_SECRET is empty and JWT_PRIVATE_KEY is not set: there is nothing to sign sessions with',
    );
  });

  it('refuses a TRUST_PROXY that is neither a boolean nor addresses', async () => {
    await expect(buildApp({ config: loadConfig({ DATABASE_URL: 'postgres://x/y', ENVIRONMENT: 'test', JWT_SECRET, TRUST_PROXY: 'not-an-ip', GOLD_POLLER_ENABLED: 'false' }) })).rejects.toThrow();
  });
});
