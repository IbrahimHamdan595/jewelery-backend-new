import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { dateField, textField } from '../../core/fields.js';
import { accountLedger, trialBalance } from '../../core/gl-reports.js';
import { HttpError } from '../../core/http-errors.js';
import { readSnapshot, type Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';

const trialBalanceQuery = z.object({ as_of: dateField, format: textField.optional() });
const ledgerQuery = z.object({ account_id: textField, start: dateField, end: dateField, format: textField.optional() });

// Excel output waits for Phase 13; Python builds the data first, so an unknown account still answers 404
const noExcel = (format: string | undefined): void => {
  if (format === 'xlsx') throw new HttpError(501, 'Excel export is not available yet.');
};

export const reportRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/trial-balance', { ...accounting, schema: { querystring: trialBalanceQuery } }, async (req) => {
    const tb = await readSnapshot(db, (tx) => trialBalance(tx, req.query.as_of));
    noExcel(req.query.format);
    return tb;
  });

  app.get('/general-ledger', { ...accounting, schema: { querystring: ledgerQuery } }, async (req) => {
    const { account_id, start, end, format } = req.query;
    const ledger = await readSnapshot(db, (tx) => accountLedger(tx, { accountId: account_id, start, end }));
    if (!ledger) throw new HttpError(404, 'Account not found');
    noExcel(format);
    return ledger;
  });
};
