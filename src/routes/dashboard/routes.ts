import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { buildDashboard } from '../../core/dashboard.js';
import type { StalenessConfig } from '../../core/gold-rate.js';
import { readSnapshot, type Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';

/** GET /api/reports/dashboard (admin): the whole payload from one snapshot. */
export const dashboardRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; gold: StalenessConfig }> = async (
  app,
  { db, auth, gold },
) => {
  app.get('/dashboard', { preValidation: auth.requireAdmin }, async () => readSnapshot(db, (tx) => buildDashboard(tx, Date.now(), gold)));
};
