import { and, asc, count, desc, eq, gte, ilike, inArray, lt, ne, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { parseCalendarFilter } from '../../core/daterange.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { supplierReceipt, supplierReceiptRow } from '../../core/receipt.js';
import { getSettings } from '../../core/settings.js';
import { Dec, toScale } from '../../core/money.js';
import { lockSupplier, nonZeroBalances } from '../../core/supplier-balances.js';
import { createPayment } from '../../core/supplier-payments.js';
import { createPurchase } from '../../core/supplier-purchases.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { supplierBalances, supplierPayments, supplierPurchaseItems, supplierPurchases, suppliers } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { categoryMissing } from '../products/routes.js';
import { pageOffset } from '../query.js';
import { escapeLike } from '../../core/fields.js';
import {
  balanceOut, paymentBody, paymentOut, purchaseBody, purchaseListOut, purchaseListQuery, purchaseOut, purchaseParams, supplierCreateBody, supplierListQuery, supplierOut, supplierParams, supplierUpdateBody, type SupplierUpdate,
} from './schemas.js';

const NOT_FOUND = 'Supplier not found';

/** The fields the body sent (null already dropped for the NOT NULL ones), by column property. */
function sentColumns(b: SupplierUpdate) {
  const cols = {
    name: b.name, contactName: b.contact_name, phone: b.phone, email: b.email, address: b.address,
    defaultCurrency: b.default_currency, paymentTerms: b.payment_terms, notes: b.notes, isActive: b.is_active,
  };
  return Object.fromEntries(Object.entries(cols).filter(([, v]) => v !== undefined)) as Partial<typeof suppliers.$inferInsert>;
}

const toBodyKey = (col: string): string => col.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

async function refuseWithBalances(tx: Tx, id: string, verb: string, tail: string): Promise<void> {
  const owed = await nonZeroBalances(tx, id);
  if (owed.length > 0) throw new HttpError(409, `Cannot ${verb} supplier with ${owed.length} non-zero balance(s)${tail}`);
}

async function applyUpdate(db: Db, id: string, body: SupplierUpdate, actorId: string) {
  return db.transaction(async (tx) => {
    const row = await lockSupplier(tx, id);
    if (!row) throw new HttpError(404, NOT_FOUND);
    if (body.is_active === false && row.isActive) {
      await refuseWithBalances(tx, id, 'deactivate', '. Settle outstanding debt first.');
    }
    const sent = sentColumns(body);
    const differs = Object.entries(sent).some(([k, v]) => row[k as keyof typeof row] !== v);
    const [updated] = differs ? await tx.update(suppliers).set({ ...sent, updatedAt: sql`now()` }).where(eq(suppliers.id, id)).returning() : [row];
    const changed = Object.fromEntries(Object.entries(sent).map(([k, v]) => [toBodyKey(k), v as string | boolean | null]));
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.SUPPLIER_UPDATED, actorUserId: actorId, refType: 'supplier', refId: id, payload: { changed } });
    return updated ?? row;
  });
}

async function softDelete(db: Db, id: string, actorId: string): Promise<void> {
  await db.transaction(async (tx) => {
    if (!(await lockSupplier(tx, id))) throw new HttpError(404, NOT_FOUND);
    await refuseWithBalances(tx, id, 'delete', '');
    await tx.update(suppliers).set({ isActive: false, updatedAt: sql`now()` }).where(eq(suppliers.id, id));
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.SUPPLIER_UPDATED, actorUserId: actorId, refType: 'supplier', refId: id, payload: { soft_delete: true } });
  });
}

async function detail(db: Db, id: string) {
  return readSnapshot(db, async (tx) => {
    const [supplier] = await tx.select().from(suppliers).where(eq(suppliers.id, id));
    if (!supplier) throw new HttpError(404, NOT_FOUND);
    const balances = await nonZeroBalances(tx, id);
    const purchases = await tx
      .select()
      .from(supplierPurchases)
      .where(eq(supplierPurchases.supplierId, id))
      .orderBy(desc(supplierPurchases.occurredAt), desc(supplierPurchases.id));
    // shortcut: ctid order; rolled-back purchases plus VACUUM can reorder items; add a line_no column if the order must hold
    const items = await tx
      .select()
      .from(supplierPurchaseItems)
      .where(inArray(supplierPurchaseItems.purchaseId, purchases.map((p) => p.id)))
      .orderBy(sql`ctid`);
    const payments = await tx.select().from(supplierPayments).where(eq(supplierPayments.supplierId, id)).orderBy(desc(supplierPayments.paidAt), desc(supplierPayments.id));
    const itemsOf = new Map<string, typeof items>();
    for (const i of items) {
      const list = itemsOf.get(i.purchaseId);
      if (list) list.push(i);
      else itemsOf.set(i.purchaseId, [i]);
    }
    return {
      supplier: supplierOut(supplier),
      balances: balances.map(balanceOut),
      purchases: purchases.map((p) => purchaseOut(p, itemsOf.get(p.id) ?? [])),
      payments: payments.map(paymentOut),
    };
  });
}

export const supplierRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const admin = { preValidation: auth.requireAdmin };

  app.get('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { querystring: supplierListQuery } }, async (req) => {
    const { search, is_active, page, page_size } = req.query;
    const where = and(
      search === '' ? undefined : ilike(suppliers.name, `%${escapeLike(search)}%`),
      is_active === undefined ? undefined : eq(suppliers.isActive, is_active),
    );
    // shortcut: unindexed sort on created_at; add an index past ~100k suppliers
    const [total, rows] = await readSnapshot(db, async (tx) => [
      (await tx.select({ n: count() }).from(suppliers).where(where))[0]?.n ?? 0,
      await tx.select().from(suppliers).where(where).orderBy(desc(suppliers.createdAt), desc(suppliers.id)).limit(page_size).offset(pageOffset(page, page_size)),
    ] as const);
    return { items: rows.map(supplierOut), total, page, page_size };
  });

  // Python's order: the calendar filter after the query is built; two statements in one snapshot ([SCALE] 5)
  app.get('/purchases/list', { ...admin, schema: { querystring: purchaseListQuery } }, async (req) => {
    const { granularity, date, supplier_id, page, page_size } = req.query;
    const range = parseCalendarFilter(granularity, date);
    const p = supplierPurchases;
    const where = and(
      supplier_id === '' ? undefined : eq(p.supplierId, supplier_id),
      range ? and(gte(p.occurredAt, range.start), lt(p.occurredAt, range.end)) : undefined,
    );
    const itemCount = sql<number>`(select count(*)::int from ${supplierPurchaseItems} where ${supplierPurchaseItems.purchaseId} = ${p.id})`;
    // shortcut: OFFSET paging, as the buyback list; switch to keyset if a client pages deep
    const [total, rows] = await readSnapshot(db, async (tx) => [
      (await tx.select({ n: count() }).from(p).where(where))[0]?.n ?? 0,
      await tx
        .select({ purchase: p, supplierName: suppliers.name, itemCount })
        .from(p)
        .leftJoin(suppliers, eq(suppliers.id, p.supplierId))
        .where(where)
        .orderBy(desc(p.occurredAt), desc(p.id))
        .limit(page_size)
        .offset(pageOffset(page, page_size)),
    ] as const);
    return { items: rows.map(purchaseListOut), total, page, page_size };
  });

  // [SCALE] 9: the purchase row, its items and the settings, three statements in one snapshot
  app.get('/purchases/:purchaseId/receipt', { ...admin, schema: { params: purchaseParams } }, async (req) =>
    readSnapshot(db, async (tx) => {
      const row = await supplierReceiptRow(tx, req.params.purchaseId);
      if (!row) throw new HttpError(404, 'Purchase not found');
      const cfg = await getSettings(tx);
      if (!cfg) throw new Error('settings row missing; run the seed'); // Python's 500
      return supplierReceipt(row, cfg);
    }),
  );

  app.post('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { body: supplierCreateBody } }, async (req, reply) => {
    const b = req.body;
    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(suppliers)
        .values({
          id: newId(), name: b.name, contactName: b.contact_name, phone: b.phone, email: b.email, address: b.address,
          defaultCurrency: b.default_currency, paymentTerms: b.payment_terms, notes: b.notes,
        })
        .returning();
      if (!row) throw new HttpError(500, 'Supplier insert returned no row');
      await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.SUPPLIER_CREATED, actorUserId: signedIn(req).id, refType: 'supplier', refId: row.id, payload: { name: row.name } });
      return row;
    });
    return reply.code(201).send(supplierOut(created));
  });

  app.patch('/:id', { ...admin, schema: { params: supplierParams, body: supplierUpdateBody } }, async (req) =>
    supplierOut(await applyUpdate(db, req.params.id, req.body, signedIn(req).id)),
  );

  app.delete('/:id', { ...admin, schema: { params: supplierParams } }, async (req, reply) => {
    await softDelete(db, req.params.id, signedIn(req).id);
    return reply.code(204).send();
  });

  app.get('/:id', { ...admin, schema: { params: supplierParams } }, async (req) => detail(db, req.params.id));

  app.post('/:id/purchases', { ...admin, schema: { params: supplierParams, body: purchaseBody } }, async (req, reply) => {
    try {
      const { purchase, items } = await db.transaction((tx) => createPurchase(tx, req.params.id, req.body, signedIn(req).id));
      return reply.code(201).send(purchaseOut(purchase, items));
    } catch (e) {
      // an unknown category_id is the products FK failing: 422, and the transaction has rolled everything back
      throw categoryMissing(e) ?? e;
    }
  });

  app.post('/:id/payments', { ...admin, schema: { params: supplierParams, body: paymentBody } }, async (req, reply) => {
    const row = await db.transaction((tx) => createPayment(tx, req.params.id, req.body, signedIn(req).id));
    return reply.code(201).send(paymentOut(row));
  });
};

export const accountsPayableRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireAdmin }, async () => {
    const b = supplierBalances;
    const rows = await db
      .select({ supplierName: suppliers.name, balance: b })
      .from(b)
      .innerJoin(suppliers, eq(suppliers.id, b.supplierId))
      .where(ne(b.balance, '0'))
      .orderBy(asc(suppliers.name), asc(b.supplierId), asc(b.unit), asc(b.karat));
    let cash = new Dec(0);
    const gold = new Map<string, InstanceType<typeof Dec>>();
    const bySupplier = new Map<string, { supplier_id: string; supplier_name: string; balances: ReturnType<typeof balanceOut>[] }>();
    for (const { supplierName, balance } of rows) {
      if (balance.unit === 'CASH') cash = cash.plus(balance.balance);
      else gold.set(balance.karat, (gold.get(balance.karat) ?? new Dec(0)).plus(balance.balance));
      const entry = bySupplier.get(balance.supplierId) ?? { supplier_id: balance.supplierId, supplier_name: supplierName, balances: [] };
      entry.balances.push(balanceOut(balance));
      bySupplier.set(balance.supplierId, entry);
    }
    return {
      total_cash_owed: rows.some((r) => r.balance.unit === 'CASH') ? toScale(cash, 3) : '0',
      total_grams_owed_by_karat: Object.fromEntries([...gold].map(([k, v]) => [k, toScale(v, 3)])),
      suppliers: [...bySupplier.values()],
    };
  });
};
