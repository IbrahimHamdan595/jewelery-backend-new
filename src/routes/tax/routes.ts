import { asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { seedTaxCodes } from '../../core/coa.js';
import { decimalString, keep, shortTextField, textField } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { vatReturnSheets } from '../../core/report-sheets.js';
import { vatReturn } from '../../core/vat.js';
import { readSnapshot, type Db } from '../../db/client.js';
import { taxCodes } from '../../db/schema.js';
import type { AuthHooks } from '../../plugins/auth.js';
import { sendXlsx } from '../download.js';
import { requiredQueryInt } from '../query.js';

// Python stored any numeric(5,2) rate (150 and -5 included); a VAT percent is 0 to 100
const rateField = decimalString({ precision: 5, scale: 2, ge: 0, le: 100, minusZero: 'refuse' });

// the code is a unique btree (shortTextField, R3)
const taxCreateBody = z.object({ code: shortTextField, name: textField.optional(), rate: rateField.default('0.00') });
// null means "unchanged" (R12); is_active takes only a JSON boolean (Python read "false" as true)
const taxUpdateBody = z.object({ rate: keep(rateField), name: keep(textField), is_active: keep(z.boolean()) });
const taxParams = z.object({ id: textField });
const vatReturnQuery = z.object({ year: requiredQueryInt(1, 9999), quarter: requiredQueryInt(1, 4), format: textField.default('') });

/** /api/accounting/tax: the tax codes and the quarterly VAT return. */
export const taxRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const accounting = { preValidation: auth.requireAccounting };

  app.post('/seed-codes', { ...accounting }, async () => ({ created: await db.transaction((tx) => seedTaxCodes(tx)) }));

  app.get('/codes', { ...accounting }, async () => ({
    items: (await db.select().from(taxCodes).orderBy(asc(taxCodes.code))).map((c) => ({ id: c.id, code: c.code, name: c.name, rate: c.rate, is_active: c.isActive })),
  }));

  app.post('/codes', { ...accounting, schema: { body: taxCreateBody } }, async (req) => {
    const { code, name, rate } = req.body;
    // [SCALE] one race-safe statement: the unique code decides
    const [row] = await db
      .insert(taxCodes)
      .values({ id: newId(), code, name: name ?? code, rate, isActive: true })
      .onConflictDoNothing({ target: taxCodes.code })
      .returning();
    if (!row) throw new HttpError(409, `Tax code ${code} already exists`);
    return { id: row.id, code: row.code, rate: row.rate };
  });

  app.patch('/codes/:id', { ...accounting, schema: { params: taxParams, body: taxUpdateBody } }, async (req) => {
    const b = req.body;
    const set: Partial<typeof taxCodes.$inferInsert> = {};
    if (b.rate !== undefined) set.rate = b.rate;
    if (b.name !== undefined) set.name = b.name;
    if (b.is_active !== undefined) set.isActive = b.is_active;
    const where = eq(taxCodes.id, req.params.id);
    // nothing to set reads the row (R13): Drizzle refuses an empty SET
    const [row] = Object.keys(set).length > 0 ? await db.update(taxCodes).set(set).where(where).returning() : await db.select().from(taxCodes).where(where);
    if (!row) throw new HttpError(404, 'Tax code not found');
    return { id: row.id, code: row.code, rate: row.rate, is_active: row.isActive };
  });

  app.get('/vat-return', { ...accounting, schema: { querystring: vatReturnQuery } }, async (req, reply) => {
    const { year, quarter, format } = req.query;
    // Python builds the return before it reads the format, so an unseeded VAT account is 422 either way
    const data = await readSnapshot(db, (tx) => vatReturn(tx, year, quarter));
    if (format === 'xlsx') return sendXlsx(reply, vatReturnSheets(data), `vat-return-${year}-Q${quarter}`);
    return data;
  });
};
