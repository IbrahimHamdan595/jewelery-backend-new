import { and, count, desc, eq, getTableColumns, ilike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Config } from '../../config.js';
import { fieldDiff, type DiffValue, type FieldChange } from '../../core/field-diff.js';
import { textField } from '../../core/fields.js';
import { currentRate, type RateCache } from '../../core/gold-rate.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { nextItemCode } from '../../core/item-code.js';
import { parseKarat } from '../../core/karat.js';
import { heldQty } from '../../core/pending-stock.js';
import { priceUnit } from '../../core/pricing.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { coinTypes, ounceTypes } from '../../db/schema.js';
import { seesCost, signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset, queryBool, queryInt } from '../query.js';
import { escapeLike } from '../../core/fields.js';
import {
  parseMarginMode, UNIT_DECIMALS, unitCreateBody, unitOut, unitParams, unitPriceOut, unitUpdateBody, type UnitCreate, type UnitUpdate,
} from './unit-schemas.js';

export type UnitKind = {
  table: typeof coinTypes;
  codeKind: 'COIN' | 'OUNCE';
  noun: 'Coin type' | 'Ounce type';
  refType: 'coin_type' | 'ounce_type';
  created: 'COIN_TYPE_CREATED' | 'OUNCE_TYPE_CREATED';
  updated: 'COIN_TYPE_UPDATED' | 'OUNCE_TYPE_UPDATED';
};

export const COIN_KIND: UnitKind = {
  table: coinTypes,
  codeKind: 'COIN',
  noun: 'Coin type',
  refType: 'coin_type',
  created: 'COIN_TYPE_CREATED',
  updated: 'COIN_TYPE_UPDATED',
};
export const OUNCE_KIND: UnitKind = {
  // shortcut: ounce_types has coin_types' exact columns (pinned by a test); the cast renames the type only
  table: ounceTypes as unknown as typeof coinTypes,
  codeKind: 'OUNCE',
  noun: 'Ounce type',
  refType: 'ounce_type',
  created: 'OUNCE_TYPE_CREATED',
  updated: 'OUNCE_TYPE_UPDATED',
};

type Row = typeof coinTypes.$inferSelect;
type Insert = typeof coinTypes.$inferInsert;
const ATTEMPTS = 3;

const listQuery = z.object({
  search: textField.default(''),
  is_active: queryBool(undefined),
  page: queryInt(1, 1),
  page_size: queryInt(50, 1, 200),
});

// every writable API field and its column; a field added to the schema without an entry here fails tsc
const COLUMN: Record<keyof UnitUpdate, keyof Insert> = {
  name_en: 'nameEn',
  name_ar: 'nameAr',
  karat: 'karat',
  weight_grams: 'weightGrams',
  markup_per_gram: 'markupPerGram',
  margin_mode: 'marginMode',
  margin_value: 'marginValue',
  min_stock_qty: 'minStockQty',
  photo_url: 'photoUrl',
  is_active: 'isActive',
};
const DECIMAL_KEYS: ReadonlySet<string> = new Set(Object.keys(UNIT_DECIMALS));

/** The fields a PATCH carries, karat then margin mode checked; `undefined` means unchanged. */
function patchOf(body: UnitUpdate): Record<string, DiffValue> {
  const entries = Object.entries(body).filter(([, v]) => v !== undefined) as Array<[string, DiffValue]>;
  const patch = Object.fromEntries(entries);
  if (typeof patch.karat === 'string') patch.karat = parseKarat(patch.karat);
  if (typeof patch.margin_mode === 'string') patch.margin_mode = parseMarginMode(patch.margin_mode);
  return patch;
}

/** What a PATCH changes against the stored row. Pure. */
function unitChange(row: Row, patch: Record<string, DiffValue>): { diff: Record<string, FieldChange>; set: Partial<Insert> } {
  const out = unitOut(row) as unknown as Record<string, DiffValue>;
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, out[k] ?? null]));
  const diff = fieldDiff(before, patch, DECIMAL_KEYS);
  const set = Object.fromEntries(Object.entries(diff).map(([k, c]) => [COLUMN[k as keyof UnitUpdate], c.to])) as Partial<Insert>;
  return { diff, set };
}

async function insertUnit(tx: Tx, kind: UnitKind, b: UnitCreate, karat: Row['karat'], mode: Row['marginMode']): Promise<Row> {
  let code = b.code ?? '';
  // an auto code that a hand-picked code already took is skipped: the next number, up to ATTEMPTS
  for (let attempt = 1; attempt <= (b.code ? 1 : ATTEMPTS); attempt++) {
    code = b.code || (await nextItemCode(tx, kind.codeKind, karat));
    const [row] = await tx
      .insert(kind.table)
      .values({
        id: newId(), code, nameEn: b.name_en, nameAr: b.name_ar, karat, weightGrams: b.weight_grams, markupPerGram: b.markup_per_gram,
        marginMode: mode, marginValue: b.margin_value, minStockQty: b.min_stock_qty, photoUrl: b.photo_url,
      })
      .onConflictDoNothing({ target: kind.table.code })
      .returning();
    if (row) return row;
  }
  throw new HttpError(409, `${kind.noun} with code '${code}' already exists`);
}

async function createUnit(db: Db, kind: UnitKind, b: UnitCreate, actorId: string): Promise<Row> {
  const karat = parseKarat(b.karat);
  const mode = parseMarginMode(b.margin_mode);
  return db.transaction(async (tx) => {
    const row = await insertUnit(tx, kind, b, karat, mode);
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT[kind.created],
      actorUserId: actorId,
      refType: kind.refType,
      refId: row.id,
      payload: {
        code: row.code, karat: row.karat, weight_grams: row.weightGrams, markup_per_gram: row.markupPerGram,
        margin_mode: row.marginMode, margin_value: row.marginValue,
      },
    });
    return row;
  });
}

async function applyUpdate(db: Db, kind: UnitKind, id: string, patch: Record<string, DiffValue>, actorId: string): Promise<Row> {
  const t = kind.table;
  return db.transaction(async (tx) => {
    // NO KEY UPDATE: buybacks and stock rows reference this row; their KEY SHARE must not deadlock with the ledger head
    const [row] = await tx.select().from(t).where(eq(t.id, id)).for('no key update');
    if (!row) throw new HttpError(404, `${kind.noun} not found`);
    const { diff, set } = unitChange(row, patch);
    if (Object.keys(diff).length === 0) return row;
    const [updated] = await tx.update(t).set({ ...set, updatedAt: sql`now()` }).where(eq(t.id, id)).returning();
    if (!updated) throw new HttpError(404, `${kind.noun} not found`);
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT[kind.updated], actorUserId: actorId, refType: kind.refType, refId: id, payload: { diff } });
    return updated;
  });
}

async function softDelete(tx: Tx, kind: UnitKind, id: string, actorId: string): Promise<void> {
  const t = kind.table;
  const [done] = await tx.update(t).set({ isActive: false, updatedAt: sql`now()` }).where(and(eq(t.id, id), eq(t.isActive, true))).returning({ id: t.id });
  if (done) {
    const payload = { diff: { is_active: { from: true, to: false } }, soft_delete: true };
    await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT[kind.updated], actorUserId: actorId, refType: kind.refType, refId: id, payload });
    return;
  }
  const [there] = await tx.select({ id: t.id }).from(t).where(eq(t.id, id));
  if (!there) throw new HttpError(404, `${kind.noun} not found`);
}

// Margin and markup are confidential: the counter (CASHIER, SALES) reads a coin or bar, and its price, without them.
const outFor = (role: string) => (r: Row & { heldQty: number }) => {
  const out = { ...unitOut(r), held_qty: r.heldQty };
  return seesCost(role) ? out : { ...out, markup_per_gram: null, margin_mode: null, margin_value: null };
};

export const unitTypeRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; kind: UnitKind; rates: RateCache; gold: Config['gold'] }> = async (
  app,
  { db, auth, kind, rates, gold },
) => {
  const t = kind.table;
  // held_qty: the pieces PENDING orders took off on_hand_qty. sql.raw: a column here would lose its table name and match the subquery's own id.
  const held = kind.codeKind === 'COIN' ? 'coin_types' : 'ounce_types';
  const withHeld = { ...getTableColumns(t), heldQty: heldQty(held, sql.raw(`${held}.id`)) };
  const admin = { preValidation: auth.requireAdmin };
  const notFound = () => new HttpError(404, `${kind.noun} not found`);
  const find = async (id: string) => {
    const [row] = await db.select(withHeld).from(t).where(eq(t.id, id));
    if (!row) throw notFound();
    return row;
  };

  app.get('/', { prefixTrailingSlash: 'no-slash', preValidation: auth.requireUser, schema: { querystring: listQuery } }, async (req) => {
    const { page, page_size, search, is_active } = req.query;
    const like = `%${escapeLike(search)}%`;
    const where = and(search ? or(ilike(t.code, like), ilike(t.nameEn, like)) : undefined, is_active === undefined ? undefined : eq(t.isActive, is_active));
    const [total, rows] = await readSnapshot(db, async (tx) => [
      (await tx.select({ n: count() }).from(t).where(where))[0]?.n ?? 0,
      await tx.select(withHeld).from(t).where(where).orderBy(desc(t.createdAt), desc(t.id)).limit(page_size).offset(pageOffset(page, page_size)),
    ] as const);
    return { items: rows.map(outFor(signedIn(req).role)), total, page, page_size };
  });

  app.get('/:id', { preValidation: auth.requireUser, schema: { params: unitParams } }, async (req) => outFor(signedIn(req).role)(await find(req.params.id)));

  app.get('/:id/price', { preValidation: auth.requireUser, schema: { params: unitParams } }, async (req) => {
    const [[row], rateRow] = await Promise.all([db.select().from(t).where(eq(t.id, req.params.id)), rates.get()]);
    if (!row) throw notFound();
    const rate = currentRate(rateRow, gold);
    const price = unitPriceOut(row, rate, priceUnit(row, rate.rate24k));
    return seesCost(signedIn(req).role) ? price : { ...price, margin_amount: null };
  });

  app.post('/', { prefixTrailingSlash: 'no-slash', ...admin, schema: { body: unitCreateBody } }, async (req, reply) =>
    reply.code(201).send(unitOut(await createUnit(db, kind, req.body, signedIn(req).id))),
  );

  app.patch('/:id', { ...admin, schema: { params: unitParams, body: unitUpdateBody } }, async (req) => {
    const { id } = req.params;
    const patch = patchOf(req.body);
    if (Object.keys(patch).length === 0) return unitOut(await find(id));
    return unitOut(await applyUpdate(db, kind, id, patch, signedIn(req).id));
  });

  app.delete('/:id', { ...admin, schema: { params: unitParams } }, async (req, reply) => {
    await db.transaction((tx) => softDelete(tx, kind, req.params.id, signedIn(req).id));
    return reply.code(204).send();
  });
};
