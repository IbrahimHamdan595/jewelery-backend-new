import { asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { BANK_ACCOUNT_TYPES, BANK_CURRENCIES, adoptSeededAccounts, cashPosition, createBankAccount, postTransfer } from '../../core/bank.js';
import { parseChoice } from '../../core/fields.js';
import {
  autoMatch, completeReconciliation, findReconciliation, matchLine, readReconciliation, startReconciliation, suggestMatches, unmatchLine,
} from '../../core/reconciliation.js';
import { readSnapshot, type Db } from '../../db/client.js';
import { bankAccounts, bankStatementLines } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import {
  accountParams, bankAccountBody, bankAccountOut, matchBody, recParams, reconciliationBody, statementLineOut, transferBody, unmatchBody,
} from './schemas.js';

/** /api/accounting/bank: bank and cash accounts. */
export const bankRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.post('/adopt-seeded', { ...accounting }, async () => ({ created: await db.transaction((tx) => adoptSeededAccounts(tx)) }));

  app.get('/accounts', { ...accounting }, async () => ({
    items: (await db.select().from(bankAccounts).orderBy(asc(bankAccounts.name), asc(bankAccounts.id))).map(bankAccountOut),
  }));

  app.post('/accounts', { ...accounting, schema: { body: bankAccountBody } }, async (req) => {
    const b = req.body;
    // S10: Python answered 500 for an unknown type and took any currency
    const account_type = parseChoice(BANK_ACCOUNT_TYPES, b.account_type, `Invalid account_type '${b.account_type}'`);
    const currency = parseChoice(BANK_CURRENCIES, b.currency, `Invalid currency '${b.currency}'`);
    const row = await db.transaction((tx) => createBankAccount(tx, { ...b, account_type, currency }, signedIn(req).id));
    return bankAccountOut(row);
  });

  app.get('/cash-position', { ...accounting }, async () => ({ accounts: await cashPosition(db) }));

  app.post('/transfers', { ...accounting, schema: { body: transferBody } }, async (req) => {
    const { entry } = await db.transaction((tx) => postTransfer(tx, req.body, signedIn(req).id));
    return { entry_no: entry.entryNo, id: entry.id };
  });

  // an unknown account has no lines: {items: []} (Python)
  app.get('/accounts/:account_id/statement-lines', { ...accounting, schema: { params: accountParams } }, async (req) => {
    const l = bankStatementLines;
    // shortcut: unpaged; page past ~20k statement lines per account
    const rows = await db.select().from(l).where(eq(l.bankAccountId, req.params.account_id)).orderBy(asc(l.stmtDate), asc(l.id));
    return { items: rows.map(statementLineOut) };
  });

  app.post('/reconciliations', { ...accounting, schema: { body: reconciliationBody } }, async (req) =>
    db.transaction((tx) => startReconciliation(tx, req.body, signedIn(req).id)),
  );

  // S6: reads write nothing
  app.get('/reconciliations/:rec_id', { ...accounting, schema: { params: recParams } }, async (req) =>
    readSnapshot(db, (tx) => readReconciliation(tx, req.params.rec_id)),
  );

  app.get('/reconciliations/:rec_id/suggestions', { ...accounting, schema: { params: recParams } }, async (req) =>
    readSnapshot(db, async (tx) => ({ suggestions: await suggestMatches(tx, await findReconciliation(tx, req.params.rec_id)) })),
  );

  app.post('/reconciliations/:rec_id/match', { ...accounting, schema: { params: recParams, body: matchBody } }, async (req) =>
    db.transaction((tx) => matchLine(tx, req.params.rec_id, req.body)),
  );

  // S4: Python had no way to undo a wrong match
  app.post('/reconciliations/:rec_id/unmatch', { ...accounting, schema: { params: recParams, body: unmatchBody } }, async (req) =>
    db.transaction((tx) => unmatchLine(tx, req.params.rec_id, req.body)),
  );

  app.post('/reconciliations/:rec_id/auto-match', { ...accounting, schema: { params: recParams } }, async (req) =>
    db.transaction((tx) => autoMatch(tx, req.params.rec_id)),
  );

  app.post('/reconciliations/:rec_id/complete', { ...accounting, schema: { params: recParams } }, async (req) =>
    db.transaction((tx) => completeReconciliation(tx, req.params.rec_id)),
  );
};
