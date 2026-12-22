import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { dateField, textField } from '../../core/fields.js';
import { accountLedger } from '../../core/gl-reports.js';
import { HttpError } from '../../core/http-errors.js';
import { computeKpis } from '../../core/kpis.js';
import { balanceSheetHtml, cashFlowHtml, incomeStatementHtml } from '../../core/pdf-documents.js';
import { accountSheets, balanceSheets, cashFlowSheets, incomeSheets, kpiSheets } from '../../core/report-sheets.js';
import { balanceSheet, cashFlow, incomeStatement } from '../../core/statements.js';
import { readSnapshot, type Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { sendPdf, sendXlsx } from '../download.js';

// Python's format and lang are free strings: only 'xlsx' and 'pdf' switch the output
const rangeQuery = z.object({ start: dateField, end: dateField, format: textField.optional(), lang: textField.optional() });
const balanceQuery = z.object({ as_of: dateField, format: textField.optional(), lang: textField.optional() });
const accountQuery = z.object({ account_id: textField, start: dateField, end: dateField, format: textField.optional() });

export const statementRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/income-statement', { ...accounting, schema: { querystring: rangeQuery } }, async (req, reply) => {
    const { start, end, format, lang = 'en' } = req.query;
    const data = await readSnapshot(db, (tx) => incomeStatement(tx, start, end));
    if (format === 'xlsx') return sendXlsx(reply, incomeSheets(data), `income-statement-${start}-${end}`);
    if (format === 'pdf') return sendPdf(reply, await app.pdf.render(incomeStatementHtml(data, lang)), `income-statement-${start}-${end}`);
    return data;
  });

  app.get('/balance-sheet', { ...accounting, schema: { querystring: balanceQuery } }, async (req, reply) => {
    const { as_of, format, lang = 'en' } = req.query;
    const data = await readSnapshot(db, (tx) => balanceSheet(tx, as_of));
    if (format === 'xlsx') return sendXlsx(reply, balanceSheets(data), `balance-sheet-${as_of}`);
    if (format === 'pdf') return sendPdf(reply, await app.pdf.render(balanceSheetHtml(data, lang)), `balance-sheet-${as_of}`);
    return data;
  });

  app.get('/cash-flow', { ...accounting, schema: { querystring: rangeQuery } }, async (req, reply) => {
    const { start, end, format, lang = 'en' } = req.query;
    // one snapshot: cashFlow runs two statements and its reconciles flag needs both to see the same ledger
    const data = await readSnapshot(db, (tx) => cashFlow(tx, start, end));
    if (format === 'xlsx') return sendXlsx(reply, cashFlowSheets(data), `cash-flow-${start}-${end}`);
    if (format === 'pdf') return sendPdf(reply, await app.pdf.render(cashFlowHtml(data, lang)), `cash-flow-${start}-${end}`);
    return data;
  });

  app.get('/kpis', { ...accounting, schema: { querystring: rangeQuery } }, async (req, reply) => {
    const { start, end, format } = req.query;
    const data = await readSnapshot(db, (tx) => computeKpis(tx, start, end));
    if (format === 'xlsx') return sendXlsx(reply, kpiSheets(data), `kpis-${start}-${end}`);
    return data;
  });

  app.get('/account-statement', { ...accounting, schema: { querystring: accountQuery } }, async (req, reply) => {
    const { account_id, start, end, format } = req.query;
    const ledger = await readSnapshot(db, (tx) => accountLedger(tx, { accountId: account_id, start, end }));
    if (!ledger) throw new HttpError(404, 'Account not found');
    // shortcut: the ledger loads every line of the window before the file streams; page from a cursor past ~200k lines
    if (format === 'xlsx') return sendXlsx(reply, accountSheets(ledger), `account-${ledger.code}-${start}-${end}`);
    return ledger;
  });
};
