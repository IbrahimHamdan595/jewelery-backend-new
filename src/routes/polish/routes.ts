import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { polishBuyback } from '../../core/polish.js';
import type { Db } from '../../db/client.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { categoryMissing } from '../products/routes.js';
import { polishBody, polishOut } from './schemas.js';

export const polishRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  app.post('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireAdmin, schema: { body: polishBody } }, async (req, reply) => {
    const p = { ...req.body, actorId: signedIn(req).id };
    try {
      const { buyback, product } = await db.transaction((tx) => polishBuyback(tx, p));
      return reply.code(201).send(polishOut(buyback.id, product));
    } catch (e) {
      // an unknown category_id is the product's foreign key failing, as in Phase 5
      throw categoryMissing(e) ?? e;
    }
  });
};
