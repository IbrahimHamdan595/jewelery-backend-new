import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HttpError } from '../../core/http-errors.js';
import { billPdfData, invoicePdfData } from '../../core/pdf-data.js';
import { billHtml, invoiceHtml } from '../../core/pdf-documents.js';
import type { Db } from '../../db/client.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { sendPdf } from '../download.js';
import { billPdfParams, invoicePdfParams, langQuery } from './schemas.js';

/** /api/accounting: the PDFs that are not a format of another route. */
export const pdfRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  app.get(
    '/ar/invoices/:invoice_id/pdf',
    { preValidation: auth.requireAccounting, schema: { params: z.object(invoicePdfParams), querystring: z.object(langQuery) } },
    async (req, reply) => {
      const data = await invoicePdfData(db, req.params.invoice_id);
      if (!data) throw new HttpError(404, 'Invoice not found');
      return sendPdf(reply, await app.pdf.render(invoiceHtml(data, req.query.lang)), `invoice-${data.invoiceNo}`);
    },
  );

  app.get(
    '/expenses/bills/:bill_id/pdf',
    { preValidation: auth.requireAccounting, schema: { params: z.object(billPdfParams), querystring: z.object(langQuery) } },
    async (req, reply) => {
      const data = await billPdfData(db, req.params.bill_id);
      if (!data) throw new HttpError(404, 'Bill not found');
      return sendPdf(reply, await app.pdf.render(billHtml(data, req.query.lang)), `bill-${data.billNo}`);
    },
  );
};
