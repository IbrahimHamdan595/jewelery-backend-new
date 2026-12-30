import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { arAging, createCustomer, createReceipt, createStandaloneInvoice, customerPage, customerStatement, listCustomers, listInvoices, verifyArControl } from '../../core/ar.js';
import { parseChoice } from '../../core/fields.js';
import { TENDER_KEYS } from '../../core/gl-fx.js';
import type { Db } from '../../db/client.js';
import { customerName } from '../../core/pdf-data.js';
import { statementHtml } from '../../core/pdf-documents.js';
import { sendPdf } from '../download.js';
import { pageOffset } from '../query.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { agingQuery, customerCreateBody, customerListQuery, customerOut, invoiceBody, invoiceListItem, invoiceListQuery, receiptBody, statementParams, statementQuery } from './schemas.js';

/** /api/accounting/ar: customers, invoices, receipts, aging, statements and verify. */
export const arRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.get('/customers', { ...accounting, schema: { querystring: customerListQuery } }, async (req) => {
    const { search, page, page_size } = req.query;
    const out = ({ openBalance, ...c }: Awaited<ReturnType<typeof listCustomers>>[number]) => ({ ...customerOut(c), open_balance: openBalance });
    if (page === undefined && page_size === undefined) return { items: (await listCustomers(db, req.query)).map(out) };
    const size = page_size ?? 25;
    const { rows, total } = await customerPage(db, { search, limit: size, offset: pageOffset(page ?? 1, size) });
    return { items: rows.map(out), total };
  });

  app.post('/customers', { ...accounting, schema: { body: customerCreateBody } }, async (req) => {
    const b = req.body;
    parseChoice(['USD', 'LBP'], b.currency, `Invalid currency '${b.currency}'`);
    return customerOut(await db.transaction((tx) => createCustomer(tx, b)));
  });

  app.get('/invoices', { ...accounting, schema: { querystring: invoiceListQuery } }, async (req) => ({
    items: (await listInvoices(db, req.query.customer_id || null, req.query.limit)).map(invoiceListItem),
  }));

  app.post('/invoices', { ...accounting, schema: { body: invoiceBody } }, async (req) => {
    const inv = await db.transaction((tx) => createStandaloneInvoice(tx, req.body, signedIn(req).id));
    return { id: inv.id, invoice_no: inv.invoiceNo, total: inv.total, status: inv.status };
  });

  app.post('/receipts', { ...accounting, schema: { body: receiptBody } }, async (req) => {
    const b = req.body;
    parseChoice(['USD', 'LBP'], b.currency, `Invalid currency '${b.currency}'`);
    parseChoice(TENDER_KEYS, b.payment_system_key, `Invalid payment_system_key '${b.payment_system_key}'`);
    const r = await db.transaction((tx) => createReceipt(tx, b, signedIn(req).id));
    return { id: r.id, receipt_no: r.receiptNo, unapplied_amount: r.unappliedAmount };
  });

  app.get('/aging', { ...accounting, schema: { querystring: agingQuery } }, async (req) => {
    const { as_of, customer_id } = req.query;
    return arAging(db, as_of, customer_id || undefined);
  });

  app.get('/customers/:customer_id/statement', { ...accounting, schema: { params: statementParams, querystring: statementQuery } }, async (req, reply) => {
    const { from, until, format, currency, lang } = req.query;
    const id = req.params.customer_id;
    if (currency !== '') parseChoice(['USD', 'LBP'], currency, `Invalid currency '${currency}'`);
    const data = await customerStatement(db, id, from, until, currency || null);
    if (format !== 'pdf') return data;
    const name = (await customerName(db, id)) ?? id;
    return sendPdf(reply, await app.pdf.render(statementHtml(data, name, lang)), `statement-${id}-${from}-${until}`);
  });

  app.get('/verify', accounting, () => verifyArControl(db));
};
