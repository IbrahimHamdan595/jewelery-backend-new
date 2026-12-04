import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { postOpeningBalances } from '../../core/opening-balances.js';
import type { Db } from '../../db/client.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { entryOut, openingBody } from './schemas.js';

export const openingRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  app.post('/opening-balances', { preValidation: auth.requireAdmin, schema: { body: openingBody } }, async (req) => {
    const b = req.body;
    const p = { asOf: b.as_of, actorId: signedIn(req).id, cashLines: b.cash_lines.map((c) => ({ systemKey: c.system_key, amount: c.amount })), goldRate24k: b.gold_rate_24k ?? null };
    return entryOut(await db.transaction((tx) => postOpeningBalances(tx, p)));
  });
};
