import { eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { coinTypes, goldLots, manualAdjustments, ounceTypes, products, type adjustmentreasonEnum } from '../db/schema.js';
import type { CanonicalValue } from './canonical.js';
import { pydanticJsonOrNull } from './datetime-out.js';
import { INT4_MAX } from './fields.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { LOT_GRAMS_MAX } from './lots.js';
import { postAdjustment } from './gl-postings.js';
import { Dec, fixedHalfEven, toScale } from './money.js';

type AdjustmentRow = typeof manualAdjustments.$inferSelect;
export type AdjustmentReason = (typeof adjustmentreasonEnum.enumValues)[number];
/** `delta` is a non-zero string at scale 3. */
export type AdjustmentIn = { targetId: string; delta: string; reason: AdjustmentReason; notes: string; actorId: string };

/** The delta as an integer, or 422. */
export function wholeDelta(delta: string, label: string): number {
  const d = new Dec(delta);
  if (!d.isInteger()) throw new HttpError(422, `delta must be an integer for ${label} adjustments`);
  return d.toNumber();
}

/** AdjustmentOut, in Python's field order. */
export const adjustmentOut = (r: AdjustmentRow) => ({
  id: r.id,
  target_type: r.targetType,
  target_id: r.targetId,
  delta: r.delta,
  reason: r.reason,
  notes: r.notes,
  occurred_at: pydanticJsonOrNull(r.occurredAt),
  actor_user_id: r.actorUserId,
  created_at: pydanticJsonOrNull(r.createdAt),
});

async function insertAdjustment(tx: Tx, target: 'LOT' | 'PRODUCT' | 'COIN_STOCK' | 'OUNCE_STOCK', a: AdjustmentIn): Promise<AdjustmentRow> {
  const [adj] = await tx
    .insert(manualAdjustments)
    .values({ id: newId(), targetType: target, targetId: a.targetId, delta: a.delta, reason: a.reason, notes: a.notes, actorUserId: a.actorId })
    .returning();
  if (!adj) throw new Error('adjustment not inserted');
  return adj;
}

/** Locks the lot, moves its remaining grams, records the adjustment and the ledger row. Returns the lot as locked, before the change. */
export async function adjustLot(tx: Tx, a: AdjustmentIn): Promise<{ adj: AdjustmentRow; lot: typeof goldLots.$inferSelect }> {
  // NO KEY UPDATE: consumptions, purchase items and buybacks reference the lot by FK; their KEY SHARE must not wait on us
  const [lot] = await tx.select().from(goldLots).where(eq(goldLots.id, a.targetId)).for('no key update');
  if (!lot) throw new HttpError(404, `Lot ${a.targetId} not found`);
  const after = new Dec(lot.weightRemainingGrams).plus(a.delta);
  const ctx = `current ${lot.weightRemainingGrams}, delta ${a.delta}`;
  if (after.lt(0)) throw new HttpError(422, `Adjustment would push lot remaining below zero: ${ctx}`);
  if (after.gt(LOT_GRAMS_MAX)) throw new HttpError(422, `Adjustment would push lot remaining above ${LOT_GRAMS_MAX}: ${ctx}`);
  const remaining = toScale(after, 3);
  const depleted = after.lte(0);
  await tx.update(goldLots).set({ weightRemainingGrams: remaining, isDepleted: depleted, updatedAt: sql`now()` }).where(eq(goldLots.id, lot.id));
  const adj = await insertAdjustment(tx, 'LOT', a);
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.MANUAL_ADJUSTMENT,
    actorUserId: a.actorId,
    refType: 'gold_lot',
    refId: lot.id,
    payload: {
      adjustment_id: adj.id,
      delta_grams: a.delta,
      reason: a.reason,
      notes: a.notes,
      remaining_before: lot.weightRemainingGrams,
      remaining_after: remaining,
      is_depleted_after: depleted,
    },
  });
  // owner 6a: only a lot loss posts (coin, bar, product adjustments and gains do not). Lock order: lot, inventory head (the append), GL head (inside postAdjustment)
  if (after.lt(lot.weightRemainingGrams)) {
    const lost = toScale(new Dec(a.delta).neg(), 3);
    // shortcut: cost per gram is cost_basis / weight_grams; a gain past weight_grams makes a later loss post more than the basis — revisit with the accountant (owner 6a)
    const cost = new Dec(lot.weightGrams).gt(0) ? fixedHalfEven(new Dec(lot.costBasisUsd).times(lost).div(lot.weightGrams), 2) : '0.00';
    // occurred_at is nullable in the schema but comes from RETURNING on a defaultNow() column
    await postAdjustment(tx, { id: adj.id, occurredAt: adj.occurredAt!, karat: lot.karat, grams: lost, costUsd: cost }, a.actorId);
  }
  return { adj, lot };
}

export const UNIT = {
  COIN_STOCK: { table: coinTypes, event: INVENTORY_EVENT.COIN_STOCK_ADJUSTED, ref: 'coin_type' },
  // shortcut: ounce_types has coin_types' exact columns; the cast renames the type only (as unit-types.ts)
  OUNCE_STOCK: { table: ounceTypes as unknown as typeof coinTypes, event: INVENTORY_EVENT.OUNCE_STOCK_ADJUSTED, ref: 'ounce_type' },
} as const;

/**
 * The only code that changes coin_types.on_hand_qty or ounce_types.on_hand_qty by hand (the route and stock-take approval both come here).
 * `extra` is merged into the ledger payload.
 */
export async function adjustUnitStock(
  tx: Tx,
  target: 'COIN_STOCK' | 'OUNCE_STOCK',
  a: AdjustmentIn,
  extra: Record<string, CanonicalValue> = {},
): Promise<AdjustmentRow> {
  const delta = wholeDelta(a.delta, 'COIN_STOCK / OUNCE_STOCK');
  const { table, event, ref } = UNIT[target];
  // NO KEY UPDATE: order items, purchase items and buybacks reference the type by FK; their KEY SHARE must not wait on us
  const [row] = await tx.select().from(table).where(eq(table.id, a.targetId)).for('no key update');
  if (!row) throw new HttpError(404, `${ref} ${a.targetId} not found`);
  const after = quantityAfter(row.onHandQty, delta);
  await tx.update(table).set({ onHandQty: after, updatedAt: sql`now()` }).where(eq(table.id, row.id));
  const adj = await insertAdjustment(tx, target, a);
  await appendInventoryEvent(tx, {
    eventType: event,
    actorUserId: a.actorId,
    refType: ref,
    refId: row.id,
    payload: { adjustment_id: adj.id, delta_qty: delta, reason: a.reason, notes: a.notes, qty_before: row.onHandQty, qty_after: after, ...extra },
  });
  return adj;
}

/** The count after a whole-number change, or 422 below 0 or above the integer column. */
function quantityAfter(current: number, delta: number): number {
  const after = current + delta;
  const ctx = `current ${current}, delta ${delta}`;
  if (after < 0) throw new HttpError(422, `Adjustment would push on_hand_qty below zero: ${ctx}`);
  if (after > INT4_MAX) throw new HttpError(422, `Adjustment would push on_hand_qty above ${INT4_MAX}: ${ctx}`);
  return after;
}

/** Owner decision 1a: 0 reads SOLD, above 0 AVAILABLE (so the item is back at the till). */
export const productStatusAfter = (qtyAfter: number): 'SOLD' | 'AVAILABLE' => (qtyAfter > 0 ? 'AVAILABLE' : 'SOLD');

/**
 * Changes a product's count and status under its row lock. SOLD, INACTIVE and RESERVED follow the new count
 * (as product creation does); MELTED is refused. `is_active` is untouched.
 */
export async function adjustProductStock(tx: Tx, a: AdjustmentIn, extra: Record<string, CanonicalValue> = {}): Promise<AdjustmentRow> {
  const delta = wholeDelta(a.delta, 'PRODUCT');
  // NO KEY UPDATE: order items, purchase items and buybacks reference the product by FK; their KEY SHARE must not wait on us
  const [p] = await tx.select().from(products).where(eq(products.id, a.targetId)).for('no key update');
  if (!p) throw new HttpError(404, `Product ${a.targetId} not found`);
  if (p.status === 'MELTED') throw new HttpError(409, `Cannot adjust ${p.code}: it was melted.`);
  const after = quantityAfter(p.onHandQty, delta);
  const status = productStatusAfter(after);
  await tx.update(products).set({ onHandQty: after, status, updatedAt: sql`now()` }).where(eq(products.id, p.id));
  const adj = await insertAdjustment(tx, 'PRODUCT', a);
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.PRODUCT_STOCK_ADJUSTED,
    actorUserId: a.actorId,
    refType: 'product',
    refId: p.id,
    payload: {
      adjustment_id: adj.id, product_code: p.code, delta_qty: delta, reason: a.reason, notes: a.notes,
      qty_before: p.onHandQty, qty_after: after, status_before: p.status, status_after: status, ...extra,
    },
  });
  return adj;
}
