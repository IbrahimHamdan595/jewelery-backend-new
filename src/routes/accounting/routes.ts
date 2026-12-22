import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { accountRoutes } from './accounts.js';
import { journalRoutes } from './journal.js';
import { openingRoutes } from './opening.js';
import { periodRoutes } from './periods.js';
import { reportRoutes } from './reports.js';
import { statementRoutes } from './statements.js';

/** /api/accounting: the chart of accounts, the journal, the reports, the statements, the periods and the opening balances (tax codes: taxRoutes). */
export const accountingRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  // not `opts`: it carries the prefix, which the child inherits already
  await app.register(accountRoutes, { db, auth });
  await app.register(journalRoutes, { db, auth });
  await app.register(reportRoutes, { db, auth });
  await app.register(statementRoutes, { prefix: '/statements', db, auth });
  await app.register(periodRoutes, { db, auth });
  await app.register(openingRoutes, { db, auth });
};
