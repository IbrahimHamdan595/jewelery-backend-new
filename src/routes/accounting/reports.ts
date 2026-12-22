import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { dateField, textField } from '../../core/fields.js';
import { accountLedger, trialBalance } from '../../core/gl-reports.js';
import { HttpError } from '../../core/http-errors.js';
import { accountSheets, trialBalanceSheets } from '../../core/report-sheets.js';
import { readSnapshot, type Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { sendXlsx } from '../download.js';

const trialBalanceQuery = z.object({ as_of: dateField, format: textField.optional() });
const ledgerQuery = z.object({ account_id: textField, start: dateField, end: dateField, format: textField.optional() });

export const reportRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/trial-balance', { ...accounting, schema: { querystring: trialBalanceQuery } }, async (req, reply) => {
    const { as_of, format } = req.query;
    const tb = await readSnapshot(db, (tx) => trialBalance(tx, as_of));
    if (format === 'xlsx') return sendXlsx(reply, trialBalanceSheets(tb), `trial-balance-${as_of}`);
    return tb;
  });

  app.get('/general-ledger', { ...accounting, schema: { querystring: ledgerQuery } }, async (req, reply) => {
    const { account_id, start, end, format } = req.query;
    const ledger = await readSnapshot(db, (tx) => accountLedger(tx, { accountId: account_id, start, end }));
    if (!ledger) throw new HttpError(404, 'Account not found');
    // shortcut: the ledger loads every line of the window before the file streams; page from a cursor past ~200k lines
    if (format === 'xlsx') return sendXlsx(reply, accountSheets(ledger), `general-ledger-${ledger.code}-${start}-${end}`);
    return ledger;
  });
};
