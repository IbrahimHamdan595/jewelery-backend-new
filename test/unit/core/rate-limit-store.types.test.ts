import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { pgRateLimitStore } from '../../../src/core/rate-limit-store.js';
import type { Db } from '../../../src/db/client.js';

// the register call below is the check: `npm run typecheck` fails if the store does not fit the plugin's option type
it('is accepted by @fastify/rate-limit as its store', async () => {
  const app = Fastify();
  await app.register(rateLimit, { store: pgRateLimitStore({} as Db), max: 5, timeWindow: '1 minute' });
  await app.ready();
  await app.close();
  expect(true).toBe(true);
});
