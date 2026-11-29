import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import { healthRoutes } from './routes/health.js';

export async function buildApp(opts: { config: Config }): Promise<FastifyInstance> {
  const { config } = opts;
  const app = Fastify({
    logger: { level: config.environment.trim().toLowerCase() === 'test' ? 'silent' : (process.env.LOG_LEVEL ?? 'info') },
  });

  // Match Starlette's CORSMiddleware: a preflight from an unlisted origin is 400 with no allow-origin.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (req.method === 'OPTIONS' && origin && req.headers['access-control-request-method'] && !config.corsOrigins.includes(origin)) {
      return reply.code(400).type('text/plain').send('Disallowed CORS origin');
    }
  });
  await app.register(cors, { origin: config.corsOrigins, credentials: true });
  await app.register(healthRoutes);
  return app;
}
