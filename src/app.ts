import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Writable } from 'node:stream';
import { serializerCompiler } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import { registerErrorHandling, validatorCompiler } from './core/http-errors.js';
import { createJwt } from './core/jwt.js';
import { errSerializer } from './core/log-serializers.js';
import { pgRateLimitStore } from './core/rate-limit-store.js';
import { createDb } from './db/client.js';
import { authHooks } from './plugins/auth.js';
import { authAuditRoutes } from './routes/auth-audit/routes.js';
import { authRoutes } from './routes/auth/routes.js';
import { healthRoutes } from './routes/health.js';
import { settingsRoutes } from './routes/settings/routes.js';
import { staffRoutes } from './routes/staff/routes.js';

// slowapi sends no rate-limit headers, so neither does Node
const NO_LIMIT_HEADERS = { 'x-ratelimit-limit': false, 'x-ratelimit-remaining': false, 'x-ratelimit-reset': false } as const;

// The frontend sends Content-Type: application/json on every call, with a body or not (logout has none). An empty
// body is no body here, so a route with a body schema answers FastAPI's 422 "Field required" at ["body"].
function acceptEmptyJson(app: FastifyInstance): void {
  const json = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') done(null, undefined);
    else json(req, body as string, done); // parseAs: 'string'
  });
}

const hops = (n: number) => (_address: string, hop: number): boolean => hop < n;

/** `logStream` is for tests, which capture the log; the default is stdout. */
export async function buildApp(opts: { config: Config; logStream?: Writable }): Promise<FastifyInstance> {
  const { config } = opts;
  // a key setup that could not accept its own tokens stops the start here, as Python's check at import does
  const jwt = await createJwt(config.jwt);
  const app = Fastify({
    logger: {
      level: config.environment.trim().toLowerCase() === 'test' ? 'silent' : config.logLevel,
      serializers: { err: errSerializer },
      stream: opts.logStream,
    },
    // Fastify treats a bare number as "trust no one"; a count n means the n nearest hops
    trustProxy: typeof config.trustProxy === 'number' ? hops(config.trustProxy) : config.trustProxy,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);
  acceptEmptyJson(app);

  // ZAP 10021: no answer may be sniffed into another content type, error pages included
  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
  });

  // Match Starlette's CORSMiddleware: a preflight from an unlisted origin is 400 with no allow-origin.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (req.method === 'OPTIONS' && origin && req.headers['access-control-request-method'] && !config.corsOrigins.includes(origin)) {
      return reply.code(400).type('text/plain').send('Disallowed CORS origin');
    }
  });
  await app.register(cors, { origin: config.corsOrigins, credentials: true });
  await app.register(cookie);
  const { db, pool } = createDb(config.databaseUrl);
  app.addHook('onClose', async () => {
    await pool.end();
  });
  // only on the routes that ask for it (login, change-password); counted in preHandler, after validation, like slowapi.
  // Fails closed: skipOnError stays false, so a store error is a 500, not an unlimited login.
  await app.register(rateLimit, {
    global: false,
    hook: 'preHandler',
    store: pgRateLimitStore(db),
    skipOnError: false,
    addHeadersOnExceeding: NO_LIMIT_HEADERS,
    addHeaders: { ...NO_LIMIT_HEADERS, 'retry-after': false },
  });
  await app.register(healthRoutes);

  const auth = authHooks(db, jwt);
  app.decorateRequest('user', null);
  await app.register(authRoutes, { prefix: '/api/auth', db, jwt, config, auth });
  await app.register(authAuditRoutes, { prefix: '/api/auth-audit', db, auth });
  await app.register(settingsRoutes, { prefix: '/api/settings', db, auth });
  await app.register(staffRoutes, { prefix: '/api/staff', db, auth });
  return app;
}
