import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { apAging, apBalances, supplierStatement, verifyApControl } from '../../core/ap.js';
import { readSnapshot, type Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { agingQuery, statementParams, statementQuery } from './schemas.js';

/** /api/accounting/ap: the control check, aging, supplier statements and balances. */
export const apRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/verify', accounting, () => verifyApControl(db));
  app.get('/aging', { ...accounting, schema: { querystring: agingQuery } }, (req) => readSnapshot(db, (tx) => apAging(tx, req.query.as_of)));
  app.get('/suppliers/:supplierId/statement', { ...accounting, schema: { params: statementParams, querystring: statementQuery } }, (req) =>
    supplierStatement(db, req.params.supplierId, req.query.from, req.query.until),
  );
  app.get('/balances', accounting, () => apBalances(db));
};
