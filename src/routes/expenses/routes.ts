import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { createBill, createVendorPayment, expenseByCategory, listBills, listExpenseAccounts, vendorSpend, verifyVendorAp } from '../../core/expenses.js';
import { parseChoice } from '../../core/fields.js';
import { TENDER_KEYS } from '../../core/gl-fx.js';
import { readSnapshot, type Db } from '../../db/client.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { billBody, billListItem, billListQuery, expenseAccountOut, paymentBody, reportQuery } from './schemas.js';

/** /api/accounting/expenses: expense accounts, vendor bills and payments, the AP check (the bill PDF is Phase 14's). */
export const expenseRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/expense-accounts', { ...accounting }, async () => ({ items: (await listExpenseAccounts(db)).map(expenseAccountOut) }));

  app.post('/bills', { ...accounting, schema: { body: billBody } }, async (req) => {
    const b = req.body;
    const currency = parseChoice(['USD', 'LBP'] as const, b.currency, `Invalid currency '${b.currency}'`);
    // S2: only the cash and bank accounts can pay a bill now (Python credited any account); null means on credit
    const key = b.payment_system_key;
    const payment_system_key = key === null ? null : parseChoice(TENDER_KEYS, key, `Invalid payment_system_key '${key}'`);
    const bill = await db.transaction((tx) => createBill(tx, { ...b, currency, payment_system_key }, signedIn(req).id));
    return { id: bill.id, bill_no: bill.billNo, total: bill.total, status: bill.status };
  });

  app.get('/bills', { ...accounting, schema: { querystring: billListQuery } }, async (req) => ({
    items: (await listBills(db, req.query.vendor_name || null)).map(billListItem),
  }));

  app.post('/payments', { ...accounting, schema: { body: paymentBody } }, async (req) => {
    const b = req.body;
    const currency = parseChoice(['USD', 'LBP'] as const, b.currency, `Invalid currency '${b.currency}'`);
    // S2: only the cash and bank accounts can pay (Python credited any account)
    const payment_system_key = parseChoice(TENDER_KEYS, b.payment_system_key, `Invalid payment_system_key '${b.payment_system_key}'`);
    const p = await db.transaction((tx) => createVendorPayment(tx, { ...b, currency, payment_system_key }, signedIn(req).id));
    return { id: p.id, payment_no: p.paymentNo, unapplied_amount: p.unappliedAmount };
  });

  app.get('/reports/by-category', { ...accounting, schema: { querystring: reportQuery } }, (req) =>
    readSnapshot(db, (tx) => expenseByCategory(tx, req.query.from, req.query.until)));

  app.get('/reports/vendor-spend', { ...accounting, schema: { querystring: reportQuery } }, (req) =>
    readSnapshot(db, (tx) => vendorSpend(tx, req.query.from, req.query.until)));

  app.get('/verify', { ...accounting }, () => readSnapshot(db, verifyVendorAp));
};
