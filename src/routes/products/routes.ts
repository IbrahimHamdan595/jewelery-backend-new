import { and, count, desc, eq, getTableColumns, ilike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { productStatusAfter } from '../../core/adjustments.js';
import { fieldDiff, type DiffValue, type FieldChange } from '../../core/field-diff.js';
import { textField } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { nextItemCode } from '../../core/item-code.js';
import { parseKarat } from '../../core/karat.js';
import { heldQty } from '../../core/pending-stock.js';
import { pgError } from '../../core/pg-error.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { products } from '../../db/schema.js';
import { seesCost, signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset, queryBool, queryInt } from '../query.js';
import { escapeLike } from '../../core/fields.js';
import { PRODUCT_DECIMALS, productCreateBody, productOut, productParams, productUpdateBody, type ProductCreate, type ProductUpdate } from './schemas.js';

const NOT_FOUND = 'Product not found';
const NO_CATEGORY = 'Category not found';
const HAS_HISTORY = 'Cannot permanently delete: this product has sales/buyback/purchase history. Deactivate it instead.';

type Row = typeof products.$inferSelect;
type Insert = typeof products.$inferInsert;

const listQuery = z.object({
  search: textField.default(''),
  category: textField.default(''),
  category_id: textField.default(''),
  karat: textField.default(''),
  status: textField.default(''),
  page: queryInt(1, 1),
  page_size: queryInt(20, 1, 100),
});

// every writable API field and its column; a field added to the schema without an entry here fails tsc
const COLUMN: Record<keyof ProductUpdate, keyof Insert> = {
  name_en: 'nameEn',
  name_ar: 'nameAr',
  category: 'category',
  category_id: 'categoryId',
  karat: 'karat',
  weight_grams: 'weightGrams',
  margin_percent: 'marginPercent',
  making_charge: 'makingCharge',
  photos: 'photos',
  is_active: 'isActive',
  min_stock_qty: 'minStockQty',
  stone_value_usd: 'stoneValueUsd',
  stone_cost_usd: 'stoneCostUsd',
  stone_carats: 'stoneCarats',
  stone_count: 'stoneCount',
  stone_cert: 'stoneCert',
  stone_note: 'stoneNote',
};
const DECIMAL_KEYS: ReadonlySet<string> = new Set(Object.keys(PRODUCT_DECIMALS));

/** A foreign key on the category column means the category does not exist. */
export function categoryMissing(e: unknown): HttpError | null {
  const pg = pgError(e);
  return pg?.code === '23503' && pg.constraint === 'fk_products_category_id' ? new HttpError(422, NO_CATEGORY) : null;
}

/** The fields a PATCH carries, karat checked; `undefined` means unchanged. Pure apart from the 422. */
function patchOf(body: ProductUpdate): Record<string, DiffValue> {
  const entries = Object.entries(body).filter(([, v]) => v !== undefined) as Array<[string, DiffValue]>;
  return Object.fromEntries(entries.map(([k, v]) => [k, k === 'karat' ? parseKarat(v as string) : v]));
}

/** What a PATCH changes against the stored row. Pure. */
function productChange(row: Row, patch: Record<string, DiffValue>): { diff: Record<string, FieldChange>; set: Partial<Insert> } {
  const out = productOut(row) as unknown as Record<string, DiffValue>;
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, out[k] ?? null]));
  const diff = fieldDiff(before, patch, DECIMAL_KEYS);
  const set = Object.fromEntries(Object.entries(diff).map(([k, c]) => [COLUMN[k as keyof ProductUpdate], c.to])) as Partial<Insert>;
  return { diff, set };
}

async function applyUpdate(db: Db, id: string, patch: Record<string, DiffValue>, actorId: string): Promise<Row> {
  return db.transaction(async (tx: Tx) => {
    // NO KEY UPDATE: an order item's KEY SHARE on this row must not deadlock with the ledger head
    const [row] = await tx.select().from(products).where(eq(products.id, id)).for('no key update');
    if (!row) throw new HttpError(404, NOT_FOUND);
    const { diff, set } = productChange(row, patch);
    if (Object.keys(diff).length === 0) return row;
    const [updated] = await tx.update(products).set({ ...set, updatedAt: sql`now()` }).where(eq(products.id, id)).returning();
    if (!updated) throw new HttpError(404, NOT_FOUND);
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.PRODUCT_UPDATED, actorUserId: actorId, refType: 'product', refId: id, payload: { diff } });
    return updated;
  });
}

async function createProduct(db: Db, b: ProductCreate, actorId: string): Promise<Row> {
  const karat = parseKarat(b.karat);
  return db.transaction(async (tx) => {
    const code = await nextItemCode(tx, 'PRODUCT', karat);
    const [row] = await tx
      .insert(products)
      .values({
        id: newId(),
        code,
        nameEn: b.name_en,
        nameAr: b.name_ar,
        category: b.category,
        categoryId: b.category_id,
        karat,
        weightGrams: b.weight_grams,
        marginPercent: b.margin_percent,
        makingCharge: b.making_charge,
        photos: b.photos,
        isActive: true,
        status: productStatusAfter(b.on_hand_qty),
        onHandQty: b.on_hand_qty,
        minStockQty: b.min_stock_qty,
        stoneValueUsd: b.stone_value_usd,
        stoneCostUsd: b.stone_cost_usd,
        stoneCarats: b.stone_carats,
        stoneCount: b.stone_count,
        stoneCert: b.stone_cert,
        stoneNote: b.stone_note,
      })
      .returning();
    if (!row) throw new Error('product not inserted');
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT.PRODUCT_CREATED,
      actorUserId: actorId,
      refType: 'product',
      refId: row.id,
      payload: { code: row.code, name_en: row.nameEn, karat: row.karat, on_hand_qty: row.onHandQty },
    });
    return row;
  });
}

async function toggleActive(db: Db, id: string, actorId: string): Promise<Row> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(products)
      .set({ isActive: sql`NOT ${products.isActive}`, updatedAt: sql`now()` })
      .where(eq(products.id, id))
      .returning();
    if (!row) throw new HttpError(404, NOT_FOUND);
    const diff = { is_active: { from: !row.isActive, to: row.isActive } };
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.PRODUCT_UPDATED, actorUserId: actorId, refType: 'product', refId: id, payload: { diff } });
    return row;
  });
}

async function softDelete(tx: Tx, id: string, actorId: string): Promise<void> {
  const [done] = await tx
    .update(products)
    .set({ isActive: false, updatedAt: sql`now()` })
    .where(and(eq(products.id, id), eq(products.isActive, true)))
    .returning({ id: products.id });
  if (done) {
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.PRODUCT_DELETED, actorUserId: actorId, refType: 'product', refId: id, payload: { soft_delete: true } });
    return;
  }
  const [there] = await tx.select({ id: products.id }).from(products).where(eq(products.id, id));
  if (!there) throw new HttpError(404, NOT_FOUND);
}

/** True when any row points at the product. One statement; the foreign keys' own checks are the backstop. */
async function isReferenced(tx: Tx, id: string): Promise<boolean> {
  // shortcut: unindexed EXISTS probes of order_items, walkin_buybacks, supplier_purchase_items and gold_lots scan those tables;
  // add an index on the probed column if one grows large
  const { rows } = await tx.execute<{ referenced: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM order_items WHERE product_id = ${id})
        OR EXISTS (SELECT 1 FROM walkin_buybacks WHERE product_id = ${id})
        OR EXISTS (SELECT 1 FROM supplier_purchase_items WHERE product_id = ${id})
        OR EXISTS (SELECT 1 FROM gold_lots WHERE source_ref_type = 'product' AND source_ref_id = ${id})
        OR EXISTS (SELECT 1 FROM manual_adjustments WHERE target_type = 'PRODUCT' AND target_id = ${id})
        OR EXISTS (SELECT 1 FROM stock_take_lines WHERE ref_type = 'PRODUCT' AND ref_id = ${id}) AS referenced`);
  return rows[0]?.referenced === true;
}

async function hardDelete(tx: Tx, id: string, actorId: string): Promise<void> {
  // FOR UPDATE: the DELETE needs this lock anyway; taking it first avoids an upgrade after the ledger head is held
  const [row] = await tx.select().from(products).where(eq(products.id, id)).for('update');
  if (!row) throw new HttpError(404, NOT_FOUND);
  if (await isReferenced(tx, id)) throw new HttpError(409, HAS_HISTORY);
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.PRODUCT_HARD_DELETED,
    actorUserId: actorId,
    refType: 'product',
    refId: id,
    payload: { code: row.code, name_en: row.nameEn, karat: row.karat, weight_grams: row.weightGrams, category: row.category, category_id: row.categoryId },
  });
  await tx.delete(products).where(eq(products.id, id));
}

function listWhere(q: z.output<typeof listQuery>) {
  const like = `%${escapeLike(q.search)}%`;
  return and(
    q.search ? or(ilike(products.nameEn, like), ilike(products.code, like)) : undefined,
    q.category ? eq(products.category, q.category) : undefined,
    q.category_id ? eq(products.categoryId, q.category_id) : undefined,
    q.karat ? eq(products.karat, parseKarat(q.karat)) : undefined,
    q.status === 'active' ? eq(products.isActive, true) : undefined,
    q.status === 'inactive' ? eq(products.isActive, false) : undefined,
  );
}

// Cost and margin are confidential: the counter (CASHIER, SALES) reads the product without them.
const outFor = (role: string) => (p: Row & { heldQty: number }) => {
  const out = { ...productOut(p), held_qty: p.heldQty };
  return seesCost(role) ? out : { ...out, cost_basis_usd: null, stone_cost_usd: null, margin_percent: null };
};
// held_qty: the pieces PENDING orders took off on_hand_qty. sql.raw: a column here would lose its table name and match the subquery's own id.
const WITH_HELD = { ...getTableColumns(products), heldQty: heldQty('products', sql.raw('products.id')) };

export const productRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const admin = { preValidation: auth.requireAdmin };
  const find = async (id: string) => {
    const [row] = await db.select(WITH_HELD).from(products).where(eq(products.id, id));
    if (!row) throw new HttpError(404, NOT_FOUND);
    return row;
  };

  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireUser, schema: { querystring: listQuery } }, async (req) => {
    const { page, page_size } = req.query;
    const where = listWhere(req.query);
    const [total, rows] = await readSnapshot(db, async (tx) => [
      (await tx.select({ n: count() }).from(products).where(where))[0]?.n ?? 0,
      await tx.select(WITH_HELD).from(products).where(where).orderBy(desc(products.createdAt), desc(products.id)).limit(page_size).offset(pageOffset(page, page_size)),
    ] as const);
    const out = outFor(signedIn(req).role);
    return { items: rows.map(out), total, page, page_size };
  });

  app.get('/:id', { preValidation: auth.requireUser, schema: { params: productParams } }, async (req) => outFor(signedIn(req).role)(await find(req.params.id)));

  app.post('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { body: productCreateBody } }, async (req, reply) => {
    try {
      return reply.code(201).send(productOut(await createProduct(db, req.body, signedIn(req).id)));
    } catch (e) {
      throw categoryMissing(e) ?? e;
    }
  });

  app.patch('/:id', { ...admin, schema: { params: productParams, body: productUpdateBody } }, async (req) => {
    const { id } = req.params;
    const patch = patchOf(req.body);
    if (Object.keys(patch).length === 0) return productOut(await find(id));
    try {
      return productOut(await applyUpdate(db, id, patch, signedIn(req).id));
    } catch (e) {
      throw categoryMissing(e) ?? e;
    }
  });

  app.patch('/:id/status', { ...admin, schema: { params: productParams } }, async (req) =>
    productOut(await toggleActive(db, req.params.id, signedIn(req).id)),
  );

  app.delete('/:id', { ...admin, schema: { params: productParams, querystring: z.object({ hard: queryBool(false) }) } }, async (req, reply) => {
    const { id } = req.params;
    const actorId = signedIn(req).id;
    try {
      await db.transaction((tx) => (req.query.hard ? hardDelete(tx, id, actorId) : softDelete(tx, id, actorId)));
    } catch (e) {
      // backstop for a foreign key the guard above does not know about
      if (pgError(e)?.code === '23503') throw new HttpError(409, HAS_HISTORY);
      throw e;
    }
    return reply.code(204).send();
  });
};
